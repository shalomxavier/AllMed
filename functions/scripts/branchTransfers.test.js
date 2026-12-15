const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

/**
 * Tests for the assignEmployeeBranch callable (branch transfers).
 *
 * The compiled functions in ../lib are exercised with stubbed firebase-admin,
 * firebase-functions, and ./config (db) modules injected via require.cache.
 * Run `npm run build` in the functions directory first, then:
 *   node --test functions/scripts/branchTransfers.test.js
 */

class StubHttpsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const libDir = path.join(__dirname, '..', 'lib');
const resolveFromLib = (spec) => require.resolve(spec, { paths: [libDir] });

const configStub = { db: null };
require.cache[resolveFromLib('./config')] = { exports: configStub };
require.cache[resolveFromLib('firebase-functions')] = {
  exports: { https: { onCall: (handler) => handler, onRequest: (handler) => handler, HttpsError: StubHttpsError } },
};
const stubFirestore = Object.assign(() => ({}), {
  FieldValue: { serverTimestamp: () => 'serverTimestamp' },
});
require.cache[resolveFromLib('firebase-admin')] = {
  exports: { firestore: stubFirestore, initializeApp: () => {}, messaging: () => ({}) },
};

const { assignEmployeeBranch } = require(resolveFromLib('./branchTransfers'));
const { todayInKolkata, addDays } = require(resolveFromLib('./branchScope'));

function createMockDb(initial) {
  const store = {
    users: {}, employees: {}, branches: {}, shifts: {}, leaves: {}, employeeBranchHistory: {}, _ids: {},
    ...JSON.parse(JSON.stringify(initial)),
  };
  let idCounter = 0;
  const writes = [];

  const makeDocRef = (coll, id) => {
    const ref = { id: id ?? `gen-${++idCounter}`, __doc: coll };
    ref.get = async () => snap(ref);
    return ref;
  };
  const snap = (ref) => {
    const data = store[ref.__doc]?.[ref.id];
    return { id: ref.id, ref, exists: data !== undefined, data: () => data };
  };
  const query = (coll, filters) => ({
    __query: true,
    get: async () => runQuery(coll, filters),
    where: (field, op, value) => query(coll, [...filters, { field, value }]),
  });
  const runQuery = (coll, filters) => ({
    docs: Object.keys(store[coll] || {})
      .filter((id) => filters.every((f) => store[coll][id][f.field] === f.value))
      .map((id) => snap(makeDocRef(coll, id))),
  });
  const makeCollection = (coll) => ({
    __collection: coll,
    doc: (id) => makeDocRef(coll, id),
    get: async () => runQuery(coll, []),
    where: (field, op, value) => query(coll, [{ field, value }]),
  });
  const transaction = {
    get: async (target) => {
      if (target.__collection) return runQuery(target.__collection, []);
      if (target.__query) return target.get();
      return snap(target);
    },
    update: (ref, data) => {
      writes.push({ op: 'update', coll: ref.__doc, id: ref.id, data });
      store[ref.__doc][ref.id] = { ...store[ref.__doc][ref.id], ...data };
    },
    set: (ref, data) => {
      writes.push({ op: 'set', coll: ref.__doc, id: ref.id, data });
      store[ref.__doc][ref.id] = data;
    },
  };
  return { collection: makeCollection, runTransaction: async (fn) => fn(transaction), store, writes };
}

const HR = { roleId: 'hr', designation: 'HR', permissions: { employees: { accessMode: 'full' } } };
const BM = {
  roleId: 'branch-manager',
  designation: 'Branch Manager',
  permissions: { employees: { accessMode: 'custom', items: { employeeManagement: { actions: ['view', 'edit'] } } } },
};
const BM_WITH_TRANSFER = {
  roleId: 'branch-manager',
  designation: 'Branch Manager',
  permissions: { employees: { accessMode: 'custom', items: { branchTransfer: { actions: ['edit'] } } } },
};
const ctx = (uid) => ({ auth: { uid } });
const today = todayInKolkata();
const eff = addDays(today, -10);

function setup(overrides = {}) {
  const db = createMockDb({
    users: { hr: HR, bm: BM, bmTransfer: BM_WITH_TRANSFER, nope: { roleId: 'hr', permissions: {} } },
    employees: { e1: { employeeCode: 'E001', employeeName: 'Emp One', workLocation: 'Branch A' } },
    branches: {
      bA: { name: 'Branch A', employeeIds: ['e1'], shiftIds: ['sA'] },
      bB: { name: 'Branch B', employeeIds: [], shiftIds: ['sB'] },
    },
    shifts: {
      sA: { startTime: '09:00', endTime: '17:00', employees: [{ assignmentId: 'a1', employeeId: 'e1', employeeCode: 'E001', fromDate: addDays(eff, -30), toDate: addDays(eff, 30) }] },
      sB: { startTime: '10:00', endTime: '18:00', employees: [] },
    },
    employeeBranchHistory: {
      h1: { employeeId: 'e1', employeeCode: 'E001', branchId: 'bA', branchName: 'Branch A', fromDate: '2025-01-01', toDate: null },
    },
    ...overrides,
  });
  configStub.db = db;
  return db;
}

const rejectsWith = (promise, code) => assert.rejects(promise, (err) => {
  assert.equal(err.code, code);
  return true;
});

const transferInput = (extra = {}) => ({
  employeeId: 'e1',
  toBranchId: 'bB',
  effectiveDate: eff,
  shiftReplacements: [{ shiftId: 'sA', assignmentKey: 'a1', destinationShiftId: 'sB' }],
  ...extra,
});

describe('assignEmployeeBranch', () => {
  it('denies users without employees.branchTransfer.edit', async () => {
    setup();
    await rejectsWith(assignEmployeeBranch(transferInput(), ctx('nope')), 'permission-denied');
    await rejectsWith(assignEmployeeBranch(transferInput(), ctx('bm')), 'permission-denied');
  });

  it('allows a branch manager granted employees.branchTransfer.edit', async () => {
    const db = setup();
    const result = await assignEmployeeBranch(transferInput(), ctx('bmTransfer'));
    assert.equal(result.transferred, true);
    assert.equal(db.store.employees.e1.branchId, 'bB');
  });

  it('rejects dates before the current stint but allows future-dated transfers', async () => {
    const db = setup();
    await rejectsWith(assignEmployeeBranch(transferInput({ effectiveDate: '2025-01-01' }), ctx('hr')), 'invalid-argument');
    const future = addDays(today, 5);
    const result = await assignEmployeeBranch(transferInput({ effectiveDate: future }), ctx('hr'));
    assert.equal(result.transferred, true);
    assert.equal(db.store.employeeBranchHistory[result.historyId].fromDate, future);
    assert.equal(db.store.employeeBranchHistory.h1.toDate, addDays(future, -1));
    assert.equal(db.store.branches.bB.memberSince.e1, future);
    assert.equal(db.store.branches.bA.formerMembers.e1, addDays(future, -1));
  });

  it('requires a replacement for shifts the new branch does not use', async () => {
    const db = setup();
    await assert.rejects(assignEmployeeBranch(transferInput({ shiftReplacements: [] }), ctx('hr')), (err) => {
      assert.equal(err.code, 'failed-precondition');
      assert.equal(err.details.assignments[0].assignmentKey, 'a1');
      return true;
    });
    assert.equal(db.writes.length, 0);
  });

  it('transfers: closes history, moves rosters, splits shifts and re-stamps later leaves', async () => {
    const db = setup({
      leaves: {
        before: { employeeId: 'e1', employeeCode: 'E001', branchId: 'bA', fromDate: addDays(eff, -5), toDate: addDays(eff, -4) },
        after: { employeeCode: 'E001', branchId: 'bA', dates: [addDays(eff, 2)] },
      },
    });
    const result = await assignEmployeeBranch(transferInput({ reportingManager: 'Boss (B1)' }), ctx('hr'));
    assert.equal(result.transferred, true);
    const { store } = db;
    const lastDay = addDays(eff, -1);

    assert.equal(store.employeeBranchHistory.h1.toDate, lastDay);
    const opened = store.employeeBranchHistory[result.historyId];
    assert.deepEqual([opened.branchId, opened.fromDate, opened.toDate], ['bB', eff, null]);

    assert.deepEqual(store.branches.bA.employeeIds, []);
    assert.equal(store.branches.bA.formerMembers.e1, lastDay);
    assert.deepEqual(store.branches.bB.employeeIds, ['e1']);
    assert.equal(store.branches.bB.memberSince.e1, eff);

    assert.equal(store.employees.e1.workLocation, 'Branch B');
    assert.equal(store.employees.e1.branchId, 'bB');
    assert.equal(store.employees.e1.reportingManager, 'Boss (B1)');

    assert.deepEqual(store.shifts.sA.employees.map((a) => [a.fromDate, a.toDate]), [[addDays(eff, -30), lastDay]]);
    assert.deepEqual(store.shifts.sB.employees.map((a) => [a.employeeId, a.fromDate, a.toDate]), [['e1', eff, addDays(eff, 30)]]);

    assert.equal(store.leaves.before.branchId, 'bA');
    assert.equal(store.leaves.after.branchId, 'bB');
    assert.equal(result.restampedLeaves, 1);
  });

  it('requires a destination shift even when the new branch also uses the current one', async () => {
    const db = setup();
    db.store.branches.bB.shiftIds = ['sA', 'sB'];
    await rejectsWith(assignEmployeeBranch(transferInput({ shiftReplacements: [] }), ctx('hr')), 'failed-precondition');
    // Keeping the same shift is expressed as an explicit replacement.
    await assignEmployeeBranch(transferInput({ shiftReplacements: [{ shiftId: 'sA', assignmentKey: 'a1', destinationShiftId: 'sA' }] }), ctx('hr'));
    const assignments = db.store.shifts.sA.employees;
    assert.deepEqual(assignments.map((a) => [a.fromDate, a.toDate]), [[addDays(eff, -30), addDays(eff, -1)], [eff, addDays(eff, 30)]]);
    assert.equal(db.store.shifts.sB.employees.length, 0);
  });

  it('blocks the transfer when the new branch has no shifts configured', async () => {
    const db = setup();
    db.store.branches.bB.shiftIds = [];
    await rejectsWith(assignEmployeeBranch(transferInput({ shiftReplacements: [] }), ctx('hr')), 'failed-precondition');
    assert.equal(db.writes.length, 0);
  });

  it('splits a leave spanning the transfer date at the boundary', async () => {
    const db = setup({
      leaves: {
        span: { employeeId: 'e1', employeeCode: 'E001', branchId: 'bA', reason: 'Casual Leave', status: 'Approved', fromDate: addDays(eff, -1), toDate: addDays(eff, 1) },
      },
    });
    const result = await assignEmployeeBranch(transferInput(), ctx('hr'));
    assert.equal(result.splitLeaves, 1);
    const original = db.store.leaves.span;
    assert.equal(original.toDate, addDays(eff, -1));
    assert.equal(original.branchId, 'bA');
    const copy = Object.values(db.store.leaves).find((l) => l.splitFromLeaveId === 'span');
    assert.ok(copy);
    assert.equal(copy.fromDate, eff);
    assert.equal(copy.toDate, addDays(eff, 1));
    assert.equal(copy.branchId, 'bB');
    assert.equal(copy.reason, 'Casual Leave');
    assert.equal(copy.status, 'Approved');
    assert.equal(copy.splitBy, 'hr');
  });

  it('splits a spanning leave stored as an explicit dates[] list', async () => {
    const dates = [addDays(eff, -2), addDays(eff, -1), eff, addDays(eff, 1)];
    const db = setup({
      leaves: { span: { employeeId: 'e1', employeeCode: 'E001', branchId: 'bA', dates } },
    });
    const result = await assignEmployeeBranch(transferInput(), ctx('hr'));
    assert.equal(result.splitLeaves, 1);
    assert.deepEqual(db.store.leaves.span.dates, dates.slice(0, 2));
    assert.equal(db.store.leaves.span.toDate, dates[1]);
    const copy = Object.values(db.store.leaves).find((l) => l.splitFromLeaveId === 'span');
    assert.deepEqual(copy.dates, dates.slice(2));
    assert.equal(copy.fromDate, eff);
    assert.equal(copy.toDate, dates[3]);
    assert.equal(copy.branchId, 'bB');
  });

  it('re-stamps undated records (recurring week-offs) to the new branch', async () => {
    const db = setup({
      leaves: {
        wo: { employeeId: 'e1', employeeCode: 'E001', branchId: 'bA', type: 'weekoff', days: ['Sunday'] },
      },
    });
    const result = await assignEmployeeBranch(transferInput(), ctx('hr'));
    assert.equal(db.store.leaves.wo.branchId, 'bB');
    assert.equal(result.restampedLeaves, 1);
    assert.equal(result.splitLeaves, 0);
  });

  it('rejects a replacement that overlaps another moved assignment at the new branch', async () => {
    const db = setup();
    db.store.shifts.sB2 = { startTime: '12:00', endTime: '20:00', employees: [{ assignmentId: 'x', employeeId: 'e1', employeeCode: 'E001', fromDate: eff, toDate: addDays(eff, 10) }] };
    db.store.branches.bB.shiftIds = ['sB', 'sB2'];
    await rejectsWith(assignEmployeeBranch(transferInput({
      shiftReplacements: [
        { shiftId: 'sA', assignmentKey: 'a1', destinationShiftId: 'sB' },
        { shiftId: 'sB2', assignmentKey: 'x', destinationShiftId: 'sB' },
      ],
    }), ctx('hr')), 'already-exists');
  });

  it('creates a closed stint from currentFromDate when no history exists yet', async () => {
    const db = setup({ employeeBranchHistory: {} });
    await rejectsWith(assignEmployeeBranch(transferInput(), ctx('hr')), 'invalid-argument');
    await assignEmployeeBranch(transferInput({ currentFromDate: '2024-06-01' }), ctx('hr'));
    const rows = Object.values(db.store.employeeBranchHistory).sort((a, b) => a.fromDate.localeCompare(b.fromDate));
    assert.deepEqual(rows.map((r) => [r.branchId, r.fromDate, r.toDate]), [['bA', '2024-06-01', addDays(eff, -1)], ['bB', eff, null]]);
  });

  it('records the first branch without a transfer', async () => {
    const db = setup({
      employees: { e1: { employeeCode: 'E001', employeeName: 'Emp One', workLocation: '' } },
      branches: { bA: { name: 'Branch A', employeeIds: [], shiftIds: [] } },
      employeeBranchHistory: {},
    });
    const result = await assignEmployeeBranch({ employeeId: 'e1', toBranchId: 'bA', effectiveDate: '2025-02-01' }, ctx('hr'));
    assert.equal(result.transferred, false);
    assert.deepEqual(db.store.branches.bA.employeeIds, ['e1']);
    assert.equal(db.store.branches.bA.memberSince.e1, '2025-02-01');
    assert.equal(db.store.employees.e1.workLocation, 'Branch A');
    assert.equal(db.store.employeeBranchHistory[result.historyId].toDate, null);
    assert.equal(db.store.branches.bA.formerMembers, undefined);
  });

  it('rejects transferring to the current branch', async () => {
    setup();
    await rejectsWith(assignEmployeeBranch(transferInput({ toBranchId: 'bA' }), ctx('hr')), 'failed-precondition');
  });
});
