import { describe, expect, it } from 'vitest';
import {
  addDays,
  branchOnDate,
  expandToStints,
  groupHistoryByEmployee,
  outsideStint,
  inManagerScope,
  managerEmployeeIdsInRange,
  stintsInRange,
  wasAtBranchInRange,
  type BranchHistoryEntry,
} from './branchHistory';

const history: BranchHistoryEntry[] = [
  { employeeId: 'e1', branchId: 'b2', branchName: 'Branch B', fromDate: '2026-03-15', toDate: null },
  { employeeId: 'e1', branchId: 'b1', branchName: 'Branch A', fromDate: '2025-01-01', toDate: '2026-03-14' },
];

describe('branchHistory', () => {
  it('adds days across month boundaries', () => {
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('resolves the branch on a given date', () => {
    expect(branchOnDate(history, 'e1', '2026-03-14')).toBe('Branch A');
    expect(branchOnDate(history, 'e1', '2026-03-15')).toBe('Branch B');
    expect(branchOnDate(history, 'e1', '2024-12-31')).toBe('');
  });

  it('falls back to the current branch for employees without history', () => {
    expect(branchOnDate(history, 'e2', '2026-03-15', 'Branch C')).toBe('Branch C');
    expect(stintsInRange(history, 'e2', '2026-03-01', '2026-03-31', 'Branch C')).toEqual([
      { branchId: '', branchName: 'Branch C', from: '2026-03-01', to: '2026-03-31' },
    ]);
  });

  it('clips stints to the requested range in chronological order', () => {
    expect(stintsInRange(groupHistoryByEmployee(history), 'e1', '2026-03-01', '2026-03-31')).toEqual([
      { branchId: 'b1', branchName: 'Branch A', from: '2026-03-01', to: '2026-03-14' },
      { branchId: 'b2', branchName: 'Branch B', from: '2026-03-15', to: '2026-03-31' },
    ]);
    expect(stintsInRange(history, 'e1', '2026-04-01', '2026-04-30')).toEqual([
      { branchId: 'b2', branchName: 'Branch B', from: '2026-04-01', to: '2026-04-30' },
    ]);
    expect(wasAtBranchInRange(history, 'e1', 'Branch A', '2026-04-01', '2026-04-30')).toBe(false);
  });

  it('scopes branch managers by membership dates', () => {
    const oldBranch = { employeeIds: [], memberSince: {}, formerMembers: { e1: '2026-03-14' } };
    const newBranch = { employeeIds: ['e1'], memberSince: { e1: '2026-03-15' }, formerMembers: {} };
    expect(inManagerScope(oldBranch, 'e1', '2026-03-10', '2026-03-14')).toBe(true);
    expect(inManagerScope(oldBranch, 'e1', '2026-03-14', '2026-03-15')).toBe(false);
    expect(inManagerScope(newBranch, 'e1', '2026-03-15')).toBe(true);
    expect(inManagerScope(newBranch, 'e1', '2026-03-14')).toBe(false);
    expect(inManagerScope({ employeeIds: ['e3'], memberSince: {}, formerMembers: {} }, 'e3', '2020-01-01')).toBe(true);
  });

  it('splits report rows by stint and filters them by branch', () => {
    const employees = [{ id: 'e1', workLocation: 'Branch B' }, { id: 'e2', workLocation: 'Branch A' }];
    const all = expandToStints(employees, history, '2026-03-01', '2026-03-31', '');
    expect(all.map((row) => [row.id, row.workLocation, row.stintFrom, row.stintTo])).toEqual([
      ['e1', 'Branch A', '2026-03-01', '2026-03-14'],
      ['e1', 'Branch B', '2026-03-15', '2026-03-31'],
      ['e2', 'Branch A', '2026-03-01', '2026-03-31'],
    ]);
    const branchA = expandToStints(employees, history, '2026-03-01', '2026-03-31', 'Branch A');
    expect(branchA.map((row) => row.id)).toEqual(['e1', 'e2']);
    expect(outsideStint(branchA[0], '2026-03-14')).toBe(false);
    expect(outsideStint(branchA[0], '2026-03-15')).toBe(true);
  });

  it('lists employees visible to a manager in a range', () => {
    const scope = { employeeIds: ['e1', 'e4'], memberSince: { e4: '2026-05-01' }, formerMembers: { e2: '2026-03-14', e3: '2026-01-31' } };
    expect(managerEmployeeIdsInRange(scope, '2026-03-01', '2026-03-31')).toEqual(['e1', 'e2']);
  });
});
