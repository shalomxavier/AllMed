const { describe, it, before, after } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { doc, setDoc, updateDoc } = require('firebase/firestore');

/**
 * Firestore rules tests for date-scoped Branch Manager access after a branch
 * transfer (branches.memberSince / branches.formerMembers) and for the
 * callable-only employeeBranchHistory collection.
 *
 * Run against the Firestore emulator:
 *   firebase emulators:exec --only firestore --project demo-allmed-rules \
 *     "node --test functions/scripts/rules-branch-scope.test.js"
 */

const PROJECT_ID = 'demo-allmed-rules';
const RULES = fs.readFileSync(path.join(__dirname, '..', '..', 'firestore.rules'), 'utf8');
const EMULATOR_AVAILABLE = Boolean(process.env.FIRESTORE_EMULATOR_HOST);

const BM_PERMS = {
  leaves: { accessMode: 'custom', items: { leaves: { actions: ['view', 'add', 'edit', 'delete'] } } },
  masters: { accessMode: 'custom', items: { branches: { actions: ['view', 'edit'] } } },
};
const FULL = { leaves: { accessMode: 'full' }, masters: { accessMode: 'full' } };

const leave = (branchId, fromDate, toDate) => ({ employeeId: 'e1', employeeCode: 'E001', branchId, fromDate, toDate, dates: [fromDate], reason: 'Casual Leave' });

let testEnv;
const dbFor = (uid) => testEnv.authenticatedContext(uid).firestore();

before(async () => {
  if (!EMULATOR_AVAILABLE) return;
  testEnv = await initializeTestEnvironment({ projectId: PROJECT_ID, firestore: { rules: RULES } });
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'users', 'oldBm'), { roleId: 'branch-manager', designation: 'Branch Manager', permissions: BM_PERMS });
    await setDoc(doc(db, 'users', 'newBm'), { roleId: 'branch-manager', designation: 'Branch Manager', permissions: BM_PERMS });
    // NOTE: uids are namespaced (hrScope) because node --test runs sibling
    // test files in parallel against the same emulator database.
    await setDoc(doc(db, 'users', 'hrScope'), { roleId: 'hr', designation: 'HR', permissions: FULL });
    await setDoc(doc(db, 'branches', 'bA'), { name: 'Branch A', managerId: 'oldBm', employeeIds: [], formerMembers: { e1: '2026-03-14' } });
    await setDoc(doc(db, 'branches', 'bB'), { name: 'Branch B', managerId: 'newBm', employeeIds: ['e1'], memberSince: { e1: '2026-03-15' } });
    await setDoc(doc(db, 'branches', 'bLegacy'), { name: 'Legacy', managerId: 'newBm', employeeIds: ['e9'] });
  });
});

after(async () => {
  if (testEnv) await testEnv.cleanup();
});

describe('branch-scoped leave rules after a transfer', { skip: !EMULATOR_AVAILABLE && 'requires the Firestore emulator' }, () => {
  it('old branch manager can write leaves up to the last day only', async () => {
    await assertSucceeds(setDoc(doc(dbFor('oldBm'), 'leaves', 'old-ok'), leave('bA', '2026-03-10', '2026-03-14')));
    await assertFails(setDoc(doc(dbFor('oldBm'), 'leaves', 'old-late'), leave('bA', '2026-03-14', '2026-03-15')));
  });

  it('new branch manager can write leaves from memberSince only', async () => {
    await assertSucceeds(setDoc(doc(dbFor('newBm'), 'leaves', 'new-ok'), leave('bB', '2026-03-15', '2026-03-16')));
    await assertFails(setDoc(doc(dbFor('newBm'), 'leaves', 'new-early'), leave('bB', '2026-03-14', '2026-03-15')));
  });

  it('current members without memberSince stay unrestricted', async () => {
    await assertSucceeds(setDoc(doc(dbFor('newBm'), 'leaves', 'legacy'), { ...leave('bLegacy', '2020-01-01', '2020-01-01'), employeeId: 'e9' }));
  });

  it('a manager cannot stamp another branch on a leave', async () => {
    await assertFails(setDoc(doc(dbFor('oldBm'), 'leaves', 'wrong-branch'), leave('bB', '2026-03-20', '2026-03-20')));
  });
});

describe('branch membership maps and history are callable-only', { skip: !EMULATOR_AVAILABLE && 'requires the Firestore emulator' }, () => {
  it('denies direct writes to employeeBranchHistory', async () => {
    await assertFails(setDoc(doc(dbFor('hrScope'), 'employeeBranchHistory', 'h1'), { employeeId: 'e1', branchId: 'bA', fromDate: '2026-01-01', toDate: null }));
  });

  it('denies direct changes to memberSince / formerMembers but allows other branch edits', async () => {
    await assertFails(updateDoc(doc(dbFor('hrScope'), 'branches', 'bB'), { memberSince: { e1: '2020-01-01' } }));
    await assertFails(updateDoc(doc(dbFor('oldBm'), 'branches', 'bA'), { 'formerMembers.e1': '2030-01-01' }));
    await assertSucceeds(updateDoc(doc(dbFor('hrScope'), 'branches', 'bB'), { name: 'Branch B (renamed)' }));
  });
});
