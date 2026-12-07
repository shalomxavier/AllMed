const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { Firestore, Timestamp } = require('firebase-admin/firestore');

const enabled = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const PATHS = ['syncState/attendance', 'syncState/attendance_MGPARTNER2'];
const CONTROL = 'scheduledFunctionState/attendanceResync';
const event = (date = '2026-12-04') => ({ scheduleTime: `${date}T01:30:00Z`, jobName: 'emulator-test' });

describe('attendance resync real Firestore transactions', { skip: !enabled }, () => {
  if (!enabled) return;
  assert.match(process.env.FIRESTORE_EMULATOR_HOST, /^(localhost|127\.0\.0\.1):\d+$/);
  assert.equal(process.env.GCLOUD_PROJECT, 'demo-allmed-attendance-resync');
  const libDir = path.join(__dirname, '..', 'lib');
  const resolveFromLib = (spec) => require.resolve(spec, { paths: [libDir] });
  const config = { db: null };
  require.cache[resolveFromLib('./config')] = { exports: config };
  const { resyncAttendanceCheckpoints } = require(resolveFromLib('./attendanceResync'));

  async function fixture(t, { missing, invalid } = {}) {
    const db = new Firestore({ projectId: `demo-resync-${randomBytes(5).toString('hex')}` });
    config.db = db;
    t.after(() => db.terminate());
    const originals = [
      { lastLogDate: new Timestamp(1796000000, 123456789), keep: { nested: ['one', 2] }, device: 'one' },
      { lastLogDate: new Timestamp(1795000000, 987654321), keep: { nested: ['two', 3] }, device: 'two' },
    ];
    for (let index = 0; index < PATHS.length; index++) {
      if (missing === index) continue;
      await db.doc(PATHS[index]).set({
        ...originals[index], lastLogDate: invalid === index ? 'not-a-timestamp' : originals[index].lastLogDate,
      });
    }
    return {
      db,
      originals: await Promise.all(PATHS.map(async (documentPath) => (await db.doc(documentPath).get()).data())),
    };
  }

  async function assertRewound(db, originals, count) {
    for (let index = 0; index < PATHS.length; index++) {
      const actual = (await db.doc(PATHS[index]).get()).data();
      assert.deepEqual(actual, {
        ...originals[index],
        lastLogDate: new Timestamp(originals[index].lastLogDate.seconds - 3888000 * count, originals[index].lastLogDate.nanoseconds),
      });
    }
  }

  it('commits once for concurrent duplicates and again for the next day', { timeout: 90000 }, async (t) => {
    const { db, originals } = await fixture(t);
    await Promise.all(Array.from({ length: 4 }, () => resyncAttendanceCheckpoints.run(event())));
    await assertRewound(db, originals, 1);
    const control = (await db.doc(CONTROL).get()).data();
    assert.equal(control.lastCompletedDate, '2026-12-04');
    assert.ok(control.completedAt instanceof Timestamp);
    await resyncAttendanceCheckpoints.run(event('2026-12-05'));
    await assertRewound(db, originals, 2);
    await resyncAttendanceCheckpoints.run(event());
    await assertRewound(db, originals, 2);
  });

  it('serializes different-date transactions and never replays a stale date', { timeout: 90000 }, async (t) => {
    const { db, originals } = await fixture(t);
    await Promise.all([
      resyncAttendanceCheckpoints.run(event()),
      resyncAttendanceCheckpoints.run(event('2026-12-05')),
    ]);
    const first = (await db.doc(PATHS[0]).get()).get('lastLogDate');
    const count = (originals[0].lastLogDate.seconds - first.seconds) / 3888000;
    assert.ok(count === 1 || count === 2);
    await assertRewound(db, originals, count);
    assert.equal((await db.doc(CONTROL).get()).get('lastCompletedDate'), '2026-12-05');
    await resyncAttendanceCheckpoints.run(event());
    await assertRewound(db, originals, count);
  });

  for (const options of [{ missing: 1 }, { invalid: 1 }]) {
    it(`rolls back both checkpoints and control for ${JSON.stringify(options)}`, async (t) => {
      const { db } = await fixture(t, options);
      const before = await Promise.all(PATHS.map(async (documentPath) => (await db.doc(documentPath).get()).data()));
      await assert.rejects(resyncAttendanceCheckpoints.run(event()), /Missing checkpoint|Invalid lastLogDate/);
      const after = await Promise.all(PATHS.map(async (documentPath) => (await db.doc(documentPath).get()).data()));
      assert.deepEqual(after, before);
      assert.equal((await db.doc(CONTROL).get()).exists, false);
    });
  }
});
