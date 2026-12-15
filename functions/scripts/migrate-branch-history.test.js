const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { planBranchHistoryMigration } = require('./migrate-branch-history');

/**
 * Unit tests for the branch-history migration planner.
 *   node --test functions/scripts/migrate-branch-history.test.js
 */

const branches = [
  { id: 'bA', data: { name: 'Branch A', employeeIds: ['e1', 'e3'] } },
  { id: 'bB', data: { name: 'Branch B', employeeIds: ['e1'] } },
];

describe('planBranchHistoryMigration', () => {
  it('seeds one open stint per employee from workLocation and fixes double membership', () => {
    const plan = planBranchHistoryMigration(
      [
        { id: 'e1', data: { employeeCode: 'E1', workLocation: 'Branch B', dateOfJoining: '2024-05-01' } },
        { id: 'e2', data: { employeeCode: 'E2', workLocation: 'Gone Branch' } },
        { id: 'e3', data: { employeeCode: 'E3', workLocation: '' } },
        { id: 'e4', data: { employeeCode: 'E4', workLocation: 'Branch A' } },
      ],
      branches,
      new Set(['e4']),
      '2023-01-01',
    );

    assert.deepEqual(plan.entries.map((e) => [e.employeeId, e.branchId, e.fromDate, e.toDate]), [
      ['e1', 'bB', '2024-05-01', null],
      ['e3', 'bA', '2023-01-01', null],
    ]);
    assert.equal(plan.skipped, 1);
    assert.deepEqual(plan.unresolved.map((u) => u.employeeId), ['e2']);
    assert.deepEqual(plan.branchUpdates.get('bA').employeeIds, ['e3']);
    assert.deepEqual(plan.branchUpdates.get('bB').memberSince, { e1: '2024-05-01' });
    assert.deepEqual(plan.removedDuplicates, [{ employeeId: 'e1', keptBranch: 'Branch B', removedFrom: 'Branch A' }]);
    assert.deepEqual(plan.employeeUpdates.find((u) => u.employeeId === 'e3').data, { branchId: 'bA', workLocation: 'Branch A' });
  });

  it('reports employees without a start date when no default is given', () => {
    const plan = planBranchHistoryMigration([{ id: 'e1', data: { workLocation: 'Branch A' } }], branches, new Set(), '');
    assert.equal(plan.entries.length, 0);
    assert.match(plan.unresolved[0].reason, /default-from/);
  });
});
