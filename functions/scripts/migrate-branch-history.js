/**
 * One-time migration that seeds employeeBranchHistory for existing employees.
 *
 * For every employee without any history entry it:
 *   1. Resolves the current branch: by employees.workLocation (branch name),
 *      falling back to branches.employeeIds membership.
 *   2. Writes one open stint { branchId, branchName, fromDate, toDate: null }.
 *      fromDate is employees.dateOfJoining when valid, else --default-from.
 *   3. Sets employees.branchId and branches.memberSince[employeeId].
 *   4. Removes the employee from any OTHER branch's employeeIds (fixes
 *      double membership left by the old BranchesPage save).
 *
 * Employees whose branch cannot be resolved are reported and skipped.
 *
 * Run from the functions directory:
 *
 *   node scripts/migrate-branch-history.js --dry-run --default-from=2024-01-01
 *   node scripts/migrate-branch-history.js --default-from=2024-01-01
 *
 * Credentials follow scripts/lib/adminAuth.js; with FIRESTORE_EMULATOR_HOST
 * set it runs against the emulator instead.
 *
 * Idempotent: employees that already have any employeeBranchHistory entry are
 * skipped, so it is safe to rerun after a partial run or after transfers.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Pure planner, exported for tests.
 * @param {{id: string, data: object}[]} employees
 * @param {{id: string, data: object}[]} branches
 * @param {Set<string>} employeesWithHistory
 * @param {string} defaultFrom
 */
function planBranchHistoryMigration(employees, branches, employeesWithHistory, defaultFrom) {
  const byName = new Map(branches.map((b) => [(b.data.name || '').trim(), b]));
  const plan = { entries: [], employeeUpdates: [], branchUpdates: new Map(), unresolved: [], removedDuplicates: [], skipped: 0 };
  const branchState = new Map(branches.map((b) => [b.id, {
    employeeIds: [...(b.data.employeeIds || [])],
    memberSince: { ...(b.data.memberSince || {}) },
  }]));
  const touch = (branchId) => plan.branchUpdates.set(branchId, branchState.get(branchId));

  for (const employee of employees) {
    if (employeesWithHistory.has(employee.id)) {
      plan.skipped++;
      continue;
    }
    const workLocation = (employee.data.workLocation || '').trim();
    const branch = (workLocation && byName.get(workLocation))
      || branches.find((b) => (b.data.employeeIds || []).includes(employee.id));
    if (!branch) {
      if (workLocation || branches.some((b) => (b.data.employeeIds || []).includes(employee.id))) {
        plan.unresolved.push({ employeeId: employee.id, employeeCode: employee.data.employeeCode || '', workLocation });
      }
      continue;
    }
    const joined = employee.data.dateOfJoining;
    const fromDate = typeof joined === 'string' && DATE_RE.test(joined) ? joined : defaultFrom;
    if (!fromDate) {
      plan.unresolved.push({ employeeId: employee.id, employeeCode: employee.data.employeeCode || '', workLocation, reason: 'no dateOfJoining; pass --default-from' });
      continue;
    }

    plan.entries.push({
      employeeId: employee.id,
      employeeCode: employee.data.employeeCode || '',
      branchId: branch.id,
      branchName: (branch.data.name || '').trim(),
      fromDate,
      toDate: null,
      reason: 'Initial branch (migration)',
    });
    plan.employeeUpdates.push({
      employeeId: employee.id,
      data: { branchId: branch.id, ...(workLocation ? {} : { workLocation: (branch.data.name || '').trim() }) },
    });

    const target = branchState.get(branch.id);
    if (!target.employeeIds.includes(employee.id)) target.employeeIds.push(employee.id);
    target.memberSince[employee.id] = fromDate;
    touch(branch.id);

    for (const other of branches) {
      if (other.id === branch.id) continue;
      const state = branchState.get(other.id);
      if (!state.employeeIds.includes(employee.id)) continue;
      state.employeeIds = state.employeeIds.filter((id) => id !== employee.id);
      delete state.memberSince[employee.id];
      touch(other.id);
      plan.removedDuplicates.push({ employeeId: employee.id, keptBranch: branch.data.name, removedFrom: other.data.name });
    }
  }
  return plan;
}

async function main() {
  const DRY_RUN = process.argv.includes('--dry-run');
  const defaultFromArg = process.argv.find((arg) => arg.startsWith('--default-from='));
  const defaultFrom = defaultFromArg ? defaultFromArg.split('=')[1] : '';
  if (defaultFrom && !DATE_RE.test(defaultFrom)) throw new Error('--default-from must be YYYY-MM-DD');

  const admin = require('firebase-admin');
  if (process.env.FIRESTORE_EMULATOR_HOST) {
    admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT || 'demo-allmed' });
  } else {
    require('./lib/adminAuth').initAdmin('migrate-branch-history-adc.json');
  }
  const db = admin.firestore();

  const [employeesSnap, branchesSnap, historySnap] = await Promise.all([
    db.collection('employees').get(),
    db.collection('branches').get(),
    db.collection('employeeBranchHistory').get(),
  ]);
  const plan = planBranchHistoryMigration(
    employeesSnap.docs.map((d) => ({ id: d.id, data: d.data() })),
    branchesSnap.docs.map((d) => ({ id: d.id, data: d.data() })),
    new Set(historySnap.docs.map((d) => d.data().employeeId)),
    defaultFrom,
  );

  console.log(`${DRY_RUN ? '[dry-run] ' : ''}History entries to create: ${plan.entries.length}`);
  console.log(`Already migrated (skipped): ${plan.skipped}`);
  console.log(`Branches to update: ${plan.branchUpdates.size}`);
  plan.removedDuplicates.forEach((d) => console.log(`  duplicate membership: ${d.employeeId} kept in "${d.keptBranch}", removed from "${d.removedFrom}"`));
  plan.unresolved.forEach((u) => console.log(`  UNRESOLVED: ${u.employeeId} (${u.employeeCode}) workLocation="${u.workLocation}"${u.reason ? ` — ${u.reason}` : ''}`));
  if (DRY_RUN) return;

  const now = admin.firestore.FieldValue.serverTimestamp();
  // History entries are the idempotency marker, so they are written last: an
  // interrupted run leaves those employees unmarked and a rerun redoes them.
  const ops = [
    ...[...plan.branchUpdates.entries()].map(([branchId, state]) => (batch) => batch.update(db.collection('branches').doc(branchId), state)),
    ...plan.employeeUpdates.map((u) => (batch) => batch.update(db.collection('employees').doc(u.employeeId), u.data)),
    ...plan.entries.map((entry) => (batch) => batch.set(db.collection('employeeBranchHistory').doc(), { ...entry, createdBy: 'migration', createdAt: now })),
  ];
  const BATCH_LIMIT = 450;
  for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
    const batch = db.batch();
    ops.slice(i, i + BATCH_LIMIT).forEach((op) => op(batch));
    await batch.commit();
  }
  console.log(`Done: ${ops.length} writes.`);
}

module.exports = { planBranchHistoryMigration };

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
