import { collection, getDocs, query, where } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { db, functions } from '@/firebase/firebase';
import { toBranchHistoryEntry, type BranchHistoryEntry } from '@/utils/branchHistory';
import type { ShiftEmployeeAssignment } from '@/utils/shiftAssignments';

export interface ShiftReplacement {
  shiftId: string;
  assignmentKey: string;
  destinationShiftId: string;
}

export interface AssignEmployeeBranchInput {
  employeeId: string;
  toBranchId: string;
  effectiveDate: string;
  currentFromDate?: string;
  shiftReplacements?: ShiftReplacement[];
  reportingManager?: string;
  reason?: string;
}

export interface AssignEmployeeBranchResult {
  historyId: string;
  transferred: boolean;
  updatedShiftIds: string[];
  restampedLeaves: number;
  splitLeaves: number;
}

const assignEmployeeBranchFn = httpsCallable<AssignEmployeeBranchInput, AssignEmployeeBranchResult>(functions, 'assignEmployeeBranch');

/** Mirrors assignmentKey in functions/src/branchTransfers.ts. */
export const assignmentKey = (assignment: Pick<ShiftEmployeeAssignment, 'assignmentId' | 'fromDate' | 'toDate'>): string =>
  assignment.assignmentId || `legacy:${assignment.fromDate ?? ''}:${assignment.toDate ?? ''}`;

export const assignEmployeeBranch = async (input: AssignEmployeeBranchInput): Promise<AssignEmployeeBranchResult> => {
  try {
    return (await assignEmployeeBranchFn(input)).data;
  } catch (error) {
    const candidate = error as { message?: string };
    throw new Error(candidate.message || 'Failed to update the employee branch.');
  }
};

export const getEmployeeBranchHistory = async (employeeId: string): Promise<BranchHistoryEntry[]> => {
  const snapshot = await getDocs(query(collection(db, 'employeeBranchHistory'), where('employeeId', '==', employeeId)));
  return snapshot.docs
    .map((d) => toBranchHistoryEntry(d.id, d.data()))
    .sort((a, b) => b.fromDate.localeCompare(a.fromDate));
};

/**
 * All stints, with branchName resolved to the branch's current name so
 * renamed branches still match name-based filters (workLocation).
 */
export const getAllBranchHistory = async (): Promise<BranchHistoryEntry[]> => {
  const [historySnapshot, branchesSnapshot] = await Promise.all([
    getDocs(collection(db, 'employeeBranchHistory')),
    getDocs(collection(db, 'branches')),
  ]);
  const currentNames = new Map(branchesSnapshot.docs.map((d) => [d.id, (d.data().name || '').trim()]));
  return historySnapshot.docs.map((d) => {
    const entry = toBranchHistoryEntry(d.id, d.data());
    return { ...entry, branchName: currentNames.get(entry.branchId) || entry.branchName };
  });
};
