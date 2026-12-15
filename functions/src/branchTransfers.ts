import * as admin from 'firebase-admin';
import * as functions from 'firebase-functions';
import { db } from './config';
import { hasUserPermission } from './permissions';
import { addDays } from './branchScope';
import { assertNoOverlap, assignmentId, normalize, readSlots, validDate, type Assignment, type Slot } from './shiftAssignments';

type ShiftReplacement = { shiftId: string; assignmentKey: string; destinationShiftId: string };

type BranchData = {
  name?: string;
  employeeIds?: string[];
  shiftIds?: string[];
  memberSince?: Record<string, string>;
  formerMembers?: Record<string, string>;
};

const HISTORY = 'employeeBranchHistory';

const fail = (code: functions.https.FunctionsErrorCode, message: string, details?: unknown): never => {
  throw new functions.https.HttpsError(code, message, details);
};

/** Stable key for an assignment; legacy rows without assignmentId are keyed by their dates. Mirrored in the frontend dialog. */
export const assignmentKey = (assignment: Assignment): string =>
  assignment.assignmentId || `legacy:${assignment.fromDate ?? ''}:${assignment.toDate ?? ''}`;

const optionalString = (value: unknown): string | undefined => (typeof value === 'string' ? value.trim() : undefined);

const parseReplacements = (value: unknown): ShiftReplacement[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail('invalid-argument', 'shiftReplacements must be a list.');
  return (value as unknown[]).map((item) => {
    const entry = (item ?? {}) as Record<string, unknown>;
    const shiftId = optionalString(entry.shiftId);
    const key = optionalString(entry.assignmentKey);
    const destinationShiftId = optionalString(entry.destinationShiftId);
    if (!shiftId || !key || !destinationShiftId) fail('invalid-argument', 'Each shift replacement needs shiftId, assignmentKey and destinationShiftId.');
    return { shiftId: shiftId!, assignmentKey: key!, destinationShiftId: destinationShiftId! };
  });
};

const leaveRange = (leave: Record<string, any>): { from: string; to: string } | null => {
  const dates: string[] = Array.isArray(leave.dates) ? leave.dates.filter((d: unknown) => typeof d === 'string' && d).sort() : [];
  if (dates.length > 0) return { from: dates[0], to: dates[dates.length - 1] };
  if (typeof leave.fromDate === 'string' && leave.fromDate && typeof leave.toDate === 'string' && leave.toDate) {
    return { from: leave.fromDate, to: leave.toDate };
  }
  return null;
};

const sameEmployee = (candidate: Assignment, employeeId: string, employeeCode: string): boolean =>
  candidate.employeeId ? candidate.employeeId === employeeId : normalize(candidate.employeeCode) === normalize(employeeCode);

/**
 * Sets an employee's branch. With no current branch this records the first
 * stint; otherwise it transfers the employee effective `effectiveDate`,
 * closing the old stint the day before. Future dates are allowed: the move is
 * applied now while every scope/history boundary uses `effectiveDate`, so the
 * old manager's coverage runs through the day before and the new manager's
 * starts on `effectiveDate`. Branch rosters,
 * memberSince/formerMembers scope maps, out-of-branch shift assignments and
 * leave branch stamps are all updated in the same transaction. Leaves spanning
 * the effective date are split at it; undated records (recurring week-offs)
 * are re-stamped to the new branch.
 */
export const assignEmployeeBranch = functions.https.onCall(async (data: Record<string, unknown>, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'User must be authenticated.');
  const uid = context.auth.uid;
  try {
    const input = data ?? {};
    const employeeId = optionalString(input.employeeId);
    const toBranchId = optionalString(input.toBranchId);
    const effectiveDate = optionalString(input.effectiveDate);
    const currentFromDate = optionalString(input.currentFromDate);
    const reportingManager = optionalString(input.reportingManager);
    const reason = optionalString(input.reason) ?? '';
    const replacements = parseReplacements(input.shiftReplacements);

    if (!employeeId || !toBranchId || !effectiveDate) fail('invalid-argument', 'employeeId, toBranchId and effectiveDate are required.');
    if (!validDate(effectiveDate)) fail('invalid-argument', 'Invalid effective date.');
    if (currentFromDate && !validDate(currentFromDate)) fail('invalid-argument', 'Invalid current branch start date.');

    // Dedicated, assignable permission — any user (including a Branch Manager)
    // may transfer once granted employees.branchTransfer.edit.
    if (!(await hasUserPermission(uid, 'employees', 'branchTransfer', 'edit'))) {
      fail('permission-denied', 'You cannot change employee branches.');
    }

    return await db.runTransaction(async (transaction) => {
      const employeeRef = db.collection('employees').doc(employeeId!);
      const employeeSnap = await transaction.get(employeeRef);
      if (!employeeSnap.exists) fail('not-found', 'Employee not found.');
      const employee = employeeSnap.data()!;
      const employeeCode = typeof employee.employeeCode === 'string' ? employee.employeeCode.trim() : '';

      const branchesSnap = await transaction.get(db.collection('branches'));
      const branches = new Map<string, BranchData>(branchesSnap.docs.map((d) => [d.id, d.data() as BranchData]));
      const toBranch = branches.get(toBranchId!);
      if (!toBranch) fail('not-found', 'Target branch not found.');

      const historySnap = await transaction.get(db.collection(HISTORY).where('employeeId', '==', employeeId));
      const openEntries = historySnap.docs
        .filter((d) => !d.data().toDate)
        .sort((a, b) => String(b.data().fromDate).localeCompare(String(a.data().fromDate)));
      const open = openEntries[0];

      const workLocation = typeof employee.workLocation === 'string' ? employee.workLocation.trim() : '';
      const currentBranchId: string | undefined = open?.data().branchId
        || (typeof employee.branchId === 'string' && branches.has(employee.branchId) ? employee.branchId : undefined)
        || [...branches.entries()].find(([, b]) => workLocation && (b.name ?? '').trim() === workLocation)?.[0];
      const isTransfer = Boolean(currentBranchId && currentBranchId !== toBranchId);
      if (open && currentBranchId === toBranchId) fail('failed-precondition', 'The employee is already at this branch.');

      const stintStart: string | undefined = open?.data().fromDate || currentFromDate;
      if (isTransfer) {
        if (!stintStart) fail('invalid-argument', 'The start date at the current branch is required.');
        if (effectiveDate! <= stintStart!) fail('invalid-argument', 'The new branch start date must be after the current branch start date.');
      }
      const lastDay = addDays(effectiveDate!, -1);

      // Every assignment continuing past the transfer date moves to a shift the
      // caller picked from the new branch's list (mandatory selection).
      const slots: Slot[] = isTransfer ? await readSlots(transaction) : [];
      const allowedShiftIds = toBranch!.shiftIds ?? [];
      const changedSlots = new Set<string>();
      if (isTransfer) {
        const affected = slots.flatMap((slot) => slot.employees
          .filter((a) => sameEmployee(a, employeeId!, employeeCode) && (!a.toDate || a.toDate >= effectiveDate!))
          .map((a) => ({ slot, assignment: a })));
        if (affected.length > 0 && allowedShiftIds.length === 0) {
          fail('failed-precondition', 'The new branch has no shifts configured to move the employee\'s assignments to.');
        }
        const missing = affected.filter(({ slot, assignment }) =>
          !replacements.some((r) => r.shiftId === slot.id && r.assignmentKey === assignmentKey(assignment)));
        if (missing.length > 0) {
          fail('failed-precondition', 'Choose a replacement shift for each assignment the new branch does not use.', {
            assignments: missing.map(({ slot, assignment }) => ({ shiftId: slot.id, assignmentKey: assignmentKey(assignment), fromDate: assignment.fromDate, toDate: assignment.toDate })),
          });
        }
        // Trim every affected assignment first so moved parts are only checked
        // against what remains.
        const moves = affected.map(({ slot, assignment }) => {
          const replacement = replacements.find((r) => r.shiftId === slot.id && r.assignmentKey === assignmentKey(assignment))!;
          const destination = slots.find((s) => s.id === replacement.destinationShiftId);
          if (!destination) fail('not-found', 'Replacement shift not found.');
          if (!allowedShiftIds.includes(destination!.id)) fail('invalid-argument', 'The replacement shift is not used by the new branch.');
          slot.employees = slot.employees.filter((candidate) => candidate !== assignment);
          if (assignment.fromDate && assignment.fromDate < effectiveDate!) slot.employees.push({ ...assignment, toDate: lastDay });
          changedSlots.add(slot.id);
          return { assignment, destination: destination! };
        });
        for (const { assignment, destination } of moves) {
          const moved: Assignment = {
            assignmentId: assignmentId(),
            employeeId: employeeId!,
            employeeCode,
            employeeName: typeof employee.employeeName === 'string' ? employee.employeeName : '',
            fromDate: assignment.fromDate && assignment.fromDate > effectiveDate! ? assignment.fromDate : effectiveDate!,
            toDate: assignment.toDate || effectiveDate!,
          };
          assertNoOverlap(slots, { id: employeeId!, employeeCode, employeeName: moved.employeeName ?? '' }, moved, destination);
          destination.employees.push(moved);
          changedSlots.add(destination.id);
        }
      }

      // Leaves: reject ranges spanning the transfer, re-stamp later ones.
      const leaveDocs = new Map<string, admin.firestore.QueryDocumentSnapshot>();
      if (isTransfer) {
        const byId = await transaction.get(db.collection('leaves').where('employeeId', '==', employeeId));
        byId.docs.forEach((d) => leaveDocs.set(d.id, d));
        if (employeeCode) {
          const byCode = await transaction.get(db.collection('leaves').where('employeeCode', '==', employeeCode));
          byCode.docs.forEach((d) => leaveDocs.set(d.id, d));
        }
      }
      const splits: admin.firestore.QueryDocumentSnapshot[] = [];
      const restamp: admin.firestore.DocumentReference[] = [];
      leaveDocs.forEach((leaveDoc) => {
        const leave = leaveDoc.data();
        const range = leaveRange(leave);
        // Undated records (recurring week-offs) follow the employee's current branch.
        if (!range) {
          if (leave.branchId === currentBranchId) restamp.push(leaveDoc.ref);
          return;
        }
        if (range.from < effectiveDate! && effectiveDate! <= range.to) splits.push(leaveDoc);
        else if (range.from >= effectiveDate! && leave.branchId === currentBranchId) restamp.push(leaveDoc.ref);
      });

      // ---- Writes ----
      const now = admin.firestore.FieldValue.serverTimestamp();
      const toBranchName = (toBranch!.name ?? '').trim();
      const startDate = effectiveDate!;

      if (isTransfer) {
        const currentBranch = branches.get(currentBranchId!)!;
        if (open) {
          transaction.update(open.ref, { toDate: lastDay, updatedAt: now, updatedBy: uid });
        } else {
          transaction.set(db.collection(HISTORY).doc(), {
            employeeId, employeeCode, branchId: currentBranchId, branchName: (currentBranch.name ?? '').trim(),
            fromDate: stintStart, toDate: lastDay, reason: '', createdBy: uid, createdAt: now,
          });
        }
      }
      const historyRef = db.collection(HISTORY).doc();
      transaction.set(historyRef, {
        employeeId, employeeCode, branchId: toBranchId, branchName: toBranchName,
        fromDate: startDate, toDate: null, reason, createdBy: uid, createdAt: now,
      });

      branches.forEach((branch, branchId) => {
        const ids = branch.employeeIds ?? [];
        if (branchId === toBranchId) {
          transaction.update(branchesSnap.docs.find((d) => d.id === branchId)!.ref, {
            employeeIds: ids.includes(employeeId!) ? ids : [...ids, employeeId],
            memberSince: { ...(branch.memberSince ?? {}), [employeeId!]: startDate },
          });
          return;
        }
        const isCurrent = branchId === currentBranchId;
        if (!ids.includes(employeeId!) && !isCurrent) return;
        const memberSince = { ...(branch.memberSince ?? {}) };
        delete memberSince[employeeId!];
        transaction.update(branchesSnap.docs.find((d) => d.id === branchId)!.ref, {
          employeeIds: ids.filter((id) => id !== employeeId),
          memberSince,
          ...(isCurrent && isTransfer ? { formerMembers: { ...(branch.formerMembers ?? {}), [employeeId!]: lastDay } } : {}),
        });
      });

      transaction.update(employeeRef, {
        workLocation: toBranchName,
        branchId: toBranchId,
        ...(reportingManager !== undefined ? { reportingManager } : {}),
      });

      slots.filter((slot) => changedSlots.has(slot.id)).forEach((slot) => {
        transaction.update(db.collection('shifts').doc(slot.id), { employees: slot.employees, updatedAt: now });
      });
      restamp.forEach((ref) => transaction.update(ref, { branchId: toBranchId }));

      // Leaves spanning the transfer are split: the original keeps its branch
      // stamp and ends the day before, and a linked copy stamped to the new
      // branch covers the rest.
      splits.forEach((leaveDoc) => {
        const leave = leaveDoc.data();
        const dates: string[] = Array.isArray(leave.dates) ? leave.dates.filter((d: unknown) => typeof d === 'string' && d).sort() : [];
        const beforeDates = dates.filter((d) => d < effectiveDate!);
        const afterDates = dates.filter((d) => d >= effectiveDate!);
        transaction.update(leaveDoc.ref, {
          ...(dates.length ? { dates: beforeDates, toDate: beforeDates[beforeDates.length - 1] } : { toDate: lastDay }),
          updatedAt: now,
          updatedBy: uid,
        });
        transaction.set(db.collection('leaves').doc(), {
          ...leave,
          ...(dates.length
            ? { dates: afterDates, fromDate: afterDates[0], toDate: afterDates[afterDates.length - 1] }
            : { fromDate: effectiveDate, toDate: leaveRange(leave)!.to }),
          branchId: toBranchId,
          splitFromLeaveId: leaveDoc.id,
          splitBy: uid,
          splitAt: now,
        });
      });

      return { historyId: historyRef.id, transferred: isTransfer, updatedShiftIds: [...changedSlots], restampedLeaves: restamp.length, splitLeaves: splits.length };
    });
  } catch (error) {
    if (error instanceof functions.https.HttpsError) throw error;
    console.error('Branch assignment failed:', error);
    throw new functions.https.HttpsError('internal', 'Failed to update the employee branch.');
  }
});
