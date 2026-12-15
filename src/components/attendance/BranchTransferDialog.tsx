import React, { useEffect, useMemo, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { collection, getDocs, query, where } from 'firebase/firestore';
import { db } from '@/firebase/firebase';
import { Modal } from '@/components/common/Modal';
import { addDays, todayInKolkata, type BranchHistoryEntry } from '@/utils/branchHistory';
import { normalizeEmployeeCode, type ShiftEmployeeAssignment } from '@/utils/shiftAssignments';
import {
  assignEmployeeBranch,
  assignmentKey,
  getEmployeeBranchHistory,
  type AssignEmployeeBranchResult,
} from '@/services/firestore/branchTransferService';

export interface TransferBranch {
  id: string;
  name: string;
  shiftIds?: string[];
  deviceIds?: string[];
}

interface ShiftSlot {
  id: string;
  name?: string;
  startTime: string;
  endTime: string;
  employees: ShiftEmployeeAssignment[];
}

interface BranchTransferDialogProps {
  open: boolean;
  employee: { id: string; employeeCode?: string; employeeName?: string; dateOfJoining?: string; reportingManager?: string };
  fromBranch: TransferBranch;
  toBranch: TransferBranch;
  reportingManagerOptions: string[];
  onClose: () => void;
  onTransferred: (result: AssignEmployeeBranchResult, reportingManager: string) => void;
}

const shiftLabel = (slot: ShiftSlot): string => `${slot.name ? `${slot.name} ` : ''}(${slot.startTime}–${slot.endTime})`;

/** Mirrors leaveRange in functions/src/branchTransfers.ts. */
const leaveRange = (leave: Record<string, unknown>): { from: string; to: string } | null => {
  const dates = Array.isArray(leave.dates) ? (leave.dates as unknown[]).filter((d): d is string => typeof d === 'string' && !!d).sort() : [];
  if (dates.length > 0) return { from: dates[0], to: dates[dates.length - 1] };
  if (typeof leave.fromDate === 'string' && leave.fromDate && typeof leave.toDate === 'string' && leave.toDate) {
    return { from: leave.fromDate, to: leave.toDate };
  }
  return null;
};

const inputClass = 'w-full px-3 py-2 text-sm text-secondary-900 border border-secondary-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent disabled:bg-secondary-100 disabled:text-secondary-500';

/**
 * Two-step branch transfer: confirm the move, then collect the dates, the
 * replacement for every shift the new branch does not use, and an optional
 * reporting manager. All writes happen in the assignEmployeeBranch callable.
 */
export const BranchTransferDialog: React.FC<BranchTransferDialogProps> = ({
  open,
  employee,
  fromBranch,
  toBranch,
  reportingManagerOptions,
  onClose,
  onTransferred,
}) => {
  const today = todayInKolkata();
  const [step, setStep] = useState<'confirm' | 'details'>('confirm');
  const [history, setHistory] = useState<BranchHistoryEntry[]>([]);
  const [slots, setSlots] = useState<ShiftSlot[]>([]);
  const [loading, setLoading] = useState(false);
  const [currentFromDate, setCurrentFromDate] = useState('');
  const [effectiveDate, setEffectiveDate] = useState(today);
  const [replacements, setReplacements] = useState<Record<string, string>>({});
  const [leaves, setLeaves] = useState<Record<string, unknown>[]>([]);
  const [reportingManager, setReportingManager] = useState(employee.reportingManager ?? '');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setStep('confirm');
    setEffectiveDate(today);
    setReplacements({});
    setReportingManager(employee.reportingManager ?? '');
    setReason('');
    setError('');
    setLoading(true);
    const leaveQueries = [
      getDocs(query(collection(db, 'leaves'), where('employeeId', '==', employee.id))),
      ...(employee.employeeCode
        ? [getDocs(query(collection(db, 'leaves'), where('employeeCode', '==', employee.employeeCode)))]
        : []),
    ];
    Promise.all([
      getEmployeeBranchHistory(employee.id),
      getDocs(collection(db, 'shifts')),
      Promise.all(leaveQueries),
    ])
      .then(([entries, shiftsSnapshot, leavesSnapshots]) => {
        setHistory(entries);
        const openEntry = entries.find((entry) => entry.toDate === null);
        setCurrentFromDate(openEntry?.fromDate || employee.dateOfJoining || '');
        setSlots(shiftsSnapshot.docs.map((d) => ({
          id: d.id,
          name: d.data().name,
          startTime: d.data().startTime ?? '',
          endTime: d.data().endTime ?? '',
          employees: d.data().employees ?? [],
        })));
        const leavesById = new Map<string, Record<string, unknown>>();
        leavesSnapshots.forEach((snap) => snap.docs.forEach((d) => leavesById.set(d.id, d.data())));
        setLeaves([...leavesById.values()]);
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load branch details.'))
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, employee.id, employee.employeeCode]);

  const hasOpenHistory = history.some((entry) => entry.toDate === null);
  const allowedShiftIds = useMemo(() => toBranch.shiftIds ?? [], [toBranch.shiftIds]);
  const destinationSlots = useMemo(
    () => slots.filter((slot) => allowedShiftIds.includes(slot.id)),
    [slots, allowedShiftIds],
  );

  const affected = useMemo(() => {
    if (!effectiveDate) return [];
    const code = normalizeEmployeeCode(employee.employeeCode);
    return slots.flatMap((slot) => slot.employees
      .filter((a) => (a.employeeId ? a.employeeId === employee.id : normalizeEmployeeCode(a.employeeCode) === code))
      .filter((a) => !a.toDate || a.toDate >= effectiveDate)
      .map((assignment) => ({ slot, assignment, key: `${slot.id}|${assignmentKey(assignment)}` })));
  }, [slots, effectiveDate, employee.id, employee.employeeCode]);

  const spanningLeaves = useMemo(() => {
    if (!effectiveDate) return 0;
    return leaves.filter((leave) => {
      const range = leaveRange(leave);
      return range !== null && range.from < effectiveDate && effectiveDate <= range.to;
    }).length;
  }, [leaves, effectiveDate]);

  useEffect(() => {
    setReplacements((prev) => {
      const next = { ...prev };
      let changed = false;
      affected.forEach(({ slot, key }) => {
        if (next[key]) return;
        // Default to keeping the same shift when the new branch allows it,
        // otherwise to the only available destination shift.
        if (allowedShiftIds.includes(slot.id)) {
          next[key] = slot.id;
          changed = true;
        } else if (destinationSlots.length === 1) {
          next[key] = destinationSlots[0].id;
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  }, [affected, allowedShiftIds, destinationSlots]);

  const validationError = (): string => {
    if (!effectiveDate) return 'Choose the date the employee starts at the new branch.';

    if (!currentFromDate) return `Enter the date the employee started at ${fromBranch.name}.`;
    if (effectiveDate <= currentFromDate) return `The new branch start date must be after ${currentFromDate}.`;
    if (affected.length > 0 && destinationSlots.length === 0) return `${toBranch.name} has no shifts configured to move the employee's assignments to.`;
    if (affected.some(({ key }) => !replacements[key])) return 'Choose a shift at the new branch for each listed assignment.';
    return '';
  };

  const handleSubmit = async () => {
    const message = validationError();
    if (message) {
      setError(message);
      return;
    }
    setSaving(true);
    setError('');
    try {
      const result = await assignEmployeeBranch({
        employeeId: employee.id,
        toBranchId: toBranch.id,
        effectiveDate,
        ...(hasOpenHistory ? {} : { currentFromDate }),
        shiftReplacements: affected.map(({ slot, assignment, key }) => ({
          shiftId: slot.id,
          assignmentKey: assignmentKey(assignment),
          destinationShiftId: replacements[key],
        })),
        reportingManager,
        reason,
      });
      onTransferred(result, reportingManager);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to transfer the employee.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} dismissible={!saving} size="xl">
      <div className="p-6 space-y-5">
        <div>
          <h2 className="text-lg font-semibold text-secondary-900">Change branch</h2>
          <p className="text-sm text-secondary-500 flex items-center gap-2 mt-1">
            {fromBranch.name} <ArrowRight size={14} /> {toBranch.name}
          </p>
        </div>

        {step === 'confirm' ? (
          <p className="text-sm text-secondary-700">
            Move <strong>{employee.employeeName || employee.employeeCode}</strong> from <strong>{fromBranch.name}</strong> to{' '}
            <strong>{toBranch.name}</strong>?
          </p>
        ) : loading ? (
          <p className="text-sm text-secondary-500">Loading branch details…</p>
        ) : (
          <>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <fieldset className="space-y-3 border border-secondary-200 rounded-lg p-3">
                <legend className="px-1 text-sm font-medium text-secondary-700">{fromBranch.name} (current)</legend>
                <label className="block text-xs font-medium text-secondary-600">
                  From date
                  <input
                    type="date"
                    className={inputClass}
                    value={currentFromDate}
                    max={today}
                    disabled={hasOpenHistory}
                    onChange={(e) => setCurrentFromDate(e.target.value)}
                  />
                </label>
              </fieldset>
              <fieldset className="space-y-3 border border-secondary-200 rounded-lg p-3">
                <legend className="px-1 text-sm font-medium text-secondary-700">{toBranch.name} (new)</legend>
                <label className="block text-xs font-medium text-secondary-600">
                  From date
                  <input
                    type="date"
                    className={inputClass}
                    value={effectiveDate}
                    min={currentFromDate ? addDays(currentFromDate, 1) : undefined}
                    onChange={(e) => setEffectiveDate(e.target.value)}
                  />
                </label>
              </fieldset>
            </div>

            {affected.length > 0 && (
              <div className="space-y-2">
                <p className="text-sm font-medium text-secondary-700">
                  Shift assignments continue at {toBranch.name} from {effectiveDate}. Choose the new branch shift for each:
                </p>
                {affected.map(({ slot, assignment, key }) => (
                  <div key={key} className="grid grid-cols-1 md:grid-cols-2 gap-2 items-center text-sm">
                    <span className="text-secondary-700">
                      {shiftLabel(slot)} · {assignment.fromDate || '—'} to {assignment.toDate || '—'}
                    </span>
                    <select
                      className={inputClass}
                      value={replacements[key] ?? ''}
                      onChange={(e) => setReplacements({ ...replacements, [key]: e.target.value })}
                    >
                      <option value="">Select shift at {toBranch.name}</option>
                      {destinationSlots.map((destination) => (
                        <option key={destination.id} value={destination.id}>{shiftLabel(destination)}</option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <label className="block text-xs font-medium text-secondary-600">
                Reporting Manager (optional)
                <select className={inputClass} value={reportingManager} onChange={(e) => setReportingManager(e.target.value)}>
                  <option value="">Select Reporting Manager</option>
                  {reportingManager && !reportingManagerOptions.includes(reportingManager) && (
                    <option value={reportingManager}>{reportingManager}</option>
                  )}
                  {reportingManagerOptions.map((option) => <option key={option} value={option}>{option}</option>)}
                </select>
              </label>
              <label className="block text-xs font-medium text-secondary-600">
                Reason (optional)
                <input type="text" className={inputClass} value={reason} onChange={(e) => setReason(e.target.value)} />
              </label>
            </div>

            {spanningLeaves > 0 && (
              <p className="text-xs text-amber-700 bg-amber-50 rounded-lg px-3 py-2">
                {spanningLeaves} leave record{spanningLeaves === 1 ? '' : 's'} span{spanningLeaves === 1 ? 's' : ''} the transfer date and will be
                split automatically: the part before {effectiveDate} stays with {fromBranch.name}, the rest moves to {toBranch.name}.
              </p>
            )}
          </>
        )}

        {error && <p className="text-sm text-red-600">{error}</p>}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="px-4 py-2 text-sm font-medium text-secondary-700 bg-secondary-100 rounded-lg hover:bg-secondary-200 transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          {step === 'confirm' ? (
            <button type="button" onClick={() => setStep('details')} className="btn-primary">
              Yes, continue
            </button>
          ) : (
            <button type="button" onClick={handleSubmit} disabled={saving || loading} className="btn-primary disabled:opacity-50">
              {saving ? 'Transferring…' : 'Transfer'}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
};
