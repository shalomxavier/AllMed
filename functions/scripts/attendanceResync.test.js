const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

const libDir = path.join(__dirname, '..', 'lib');
const resolveFromLib = (spec) => require.resolve(spec, { paths: [libDir] });
const config = { db: null };
const logs = [];
require.cache[resolveFromLib('./config')] = { exports: config };
require.cache[resolveFromLib('firebase-functions/logger')] = {
  exports: {
    info: (message, data) => logs.push({ level: 'info', message, data }),
    error: (message, data) => logs.push({ level: 'error', message, data }),
  },
};
require.cache[resolveFromLib('firebase-functions/v2/scheduler')] = {
  exports: { onSchedule: (options, handler) => ({ options, run: handler }) },
};
const { resyncAttendanceCheckpoints: scheduled } = require(resolveFromLib('./attendanceResync'));
const PATHS = ['syncState/attendance', 'syncState/attendance_MGPARTNER2'];
const CONTROL = 'scheduledFunctionState/attendanceResync';
const SECONDS = 3888000;
const event = (scheduleTime = '2026-12-04T01:30:00Z') => ({ scheduleTime, jobName: 'test-job' });
const initial = () => ({
  [PATHS[0]]: { lastLogDate: new Timestamp(1796000000, 123456789), device: 'one', nested: { keep: true } },
  [PATHS[1]]: { lastLogDate: new Timestamp(1795000000, 987654321), device: 'two', cursor: 17 },
});

function mockDb(seed = initial()) {
  let store = { ...seed };
  let queue = Promise.resolve();
  const db = {
    committedWrites: [],
    failCommit: false,
    retryCallback: false,
    get store() { return store; },
    doc: (documentPath) => ({ path: documentPath }),
    runTransaction(callback) {
      const execute = async () => {
        const attempt = async () => {
          const writes = [];
          const snapshot = (ref) => ({
            exists: store[ref.path] !== undefined,
            ref,
            get: (key) => store[ref.path]?.[key],
          });
          const tx = {
            get: async (ref) => { assert.equal(writes.length, 0); return snapshot(ref); },
            getAll: async (...refs) => { assert.equal(writes.length, 0); return refs.map(snapshot); },
            update: (ref, data) => writes.push({ type: 'update', path: ref.path, data }),
            set: (ref, data) => writes.push({ type: 'set', path: ref.path, data }),
          };
          const outcome = await callback(tx);
          return { outcome, writes };
        };
        if (db.retryCallback) await attempt();
        const { outcome, writes } = await attempt();
        if (db.failCommit) throw new Error('Injected commit failure');
        const nextStore = { ...store };
        for (const write of writes) {
          if (write.type === 'update') {
            assert.ok(nextStore[write.path]);
            nextStore[write.path] = { ...nextStore[write.path], ...write.data };
          } else nextStore[write.path] = write.data;
        }
        store = nextStore;
        db.committedWrites.push(...writes);
        return outcome;
      };
      const promise = queue.then(execute);
      queue = promise.catch(() => {});
      return promise;
    },
  };
  config.db = db;
  return db;
}

function assertRewound(db, seed, count = 1) {
  for (const checkpoint of PATHS) {
    const previous = seed[checkpoint].lastLogDate;
    const next = new Timestamp(previous.seconds - SECONDS * count, previous.nanoseconds);
    assert.deepEqual(db.store[checkpoint], { ...seed[checkpoint], lastLogDate: next });
  }
}

describe('scheduled attendance checkpoint resync', () => {
  beforeEach(() => { logs.length = 0; });

  it('configures daily 7 AM IST, bounded retries and single concurrency', () => {
    assert.deepEqual(scheduled.options, {
      schedule: '0 7 * * *', timeZone: 'Asia/Kolkata', region: 'us-central1',
      maxInstances: 1, concurrency: 1, timeoutSeconds: 120,
      retryCount: 3, maxRetrySeconds: 3600, minBackoffSeconds: 60,
      maxBackoffSeconds: 300, maxDoublings: 2,
    });
  });

  it('independently rewinds exact seconds, preserves nanos and every other field, and audits success', async () => {
    const seed = initial();
    const db = mockDb(seed);
    await scheduled.run(event());
    assertRewound(db, seed);
    assert.equal(db.store[CONTROL].lastCompletedDate, '2026-12-04');
    assert.equal(db.store[CONTROL].scheduleTime, event().scheduleTime);
    assert.ok(db.store[CONTROL].completedAt);
    assert.deepEqual(db.store[CONTROL].checkpoints, PATHS.map((documentPath) => ({
      path: documentPath, previous: seed[documentPath].lastLogDate, next: db.store[documentPath].lastLogDate,
    })));
    for (const write of db.committedWrites.filter((write) => write.type === 'update')) {
      assert.deepEqual(Object.keys(write.data), ['lastLogDate']);
    }
    assert.equal(logs.at(-1).data.result, 'completed');
    assert.equal(logs.at(-1).data.executionDate, '2026-12-04');
    assert.equal(logs.at(-1).data.checkpoints.length, 2);
  });

  for (const missingPath of PATHS) {
    it(`does not change anything if ${missingPath} is missing`, async () => {
      const seed = initial();
      delete seed[missingPath];
      const db = mockDb(seed);
      await assert.rejects(scheduled.run(event()), /Missing checkpoint/);
      assert.deepEqual(db.store, seed);
      assert.equal(db.committedWrites.length, 0);
      assert.equal(logs.at(-1).level, 'error');
      assert.equal(logs.at(-1).data.result, 'failed');
    });
  }

  for (const invalid of [undefined, null, '2026-12-04', new Date(), { seconds: 1796000000, nanoseconds: 0 }]) {
    for (const invalidPath of PATHS) {
      it(`rejects ${String(invalid)} in ${invalidPath} without committing either document`, async () => {
        const seed = initial();
        seed[invalidPath].lastLogDate = invalid;
        const db = mockDb(seed);
        await assert.rejects(scheduled.run(event()), /Invalid lastLogDate/);
        assert.deepEqual(db.store, seed);
        assert.equal(db.committedWrites.length, 0);
      });
    }
  }

  it('rejects timestamp underflow before writing either checkpoint', async () => {
    const seed = initial();
    seed[PATHS[1]].lastLogDate = new Timestamp(-62135596800, 1);
    const db = mockDb(seed);
    await assert.rejects(scheduled.run(event()));
    assert.deepEqual(db.store, seed);
    assert.equal(db.committedWrites.length, 0);
  });

  it('keeps both checkpoints and control unchanged on commit failure and permits retry', async () => {
    const seed = initial();
    const db = mockDb(seed);
    db.failCommit = true;
    await assert.rejects(scheduled.run(event()), /Injected commit failure/);
    assert.deepEqual(db.store, seed);
    db.failCommit = false;
    await scheduled.run(event());
    assertRewound(db, seed);
    assert.equal(db.store[CONTROL].lastCompletedDate, '2026-12-04');
  });

  it('preserves an existing completion marker when a later execution fails', async () => {
    const seed = {
      ...initial(),
      [CONTROL]: { lastCompletedDate: '2026-12-03', scheduleTime: '2026-12-03T01:30:00Z' },
    };
    const db = mockDb(seed);
    db.failCommit = true;
    await assert.rejects(scheduled.run(event()), /Injected commit failure/);
    assert.deepEqual(db.store, seed);
    assert.equal(db.committedWrites.length, 0);
  });

  it('skips same-day duplicate invocations, including different invocation times', async () => {
    const seed = initial();
    const db = mockDb(seed);
    await Promise.all([scheduled.run(event()), scheduled.run(event()), scheduled.run(event('2026-12-04T09:00:00Z'))]);
    assertRewound(db, seed);
    assert.equal(db.committedWrites.length, 3);
    assert.equal(logs.filter((log) => log.data.result === 'skipped').length, 2);
  });

  it('skips stale dates and processes the following date once', async () => {
    const seed = initial();
    const db = mockDb(seed);
    await scheduled.run(event());
    await scheduled.run(event('2026-12-03T01:30:00Z'));
    assertRewound(db, seed);
    await scheduled.run(event('2026-12-05T01:30:00Z'));
    assertRewound(db, seed, 2);
    assert.equal(db.store[CONTROL].lastCompletedDate, '2026-12-05');
  });

  it('derives the day from scheduled time in IST, including across UTC midnight', async () => {
    const db = mockDb();
    await scheduled.run(event('2026-12-03T20:00:00Z'));
    assert.equal(db.store[CONTROL].lastCompletedDate, '2026-12-04');
  });

  it('accepts RFC3339 scheduleTime with a numeric UTC offset', async () => {
    const db = mockDb();
    await scheduled.run(event('2026-12-04T07:00:00+05:30'));
    assert.equal(db.store[CONTROL].lastCompletedDate, '2026-12-04');
  });

  it('does not emit success inside retried transaction callbacks', async () => {
    const seed = initial();
    const db = mockDb(seed);
    db.retryCallback = true;
    await scheduled.run(event());
    assertRewound(db, seed);
    assert.equal(logs.filter((log) => log.data.result === 'completed').length, 1);
  });

  for (const invalid of ['', 'not-a-time', undefined, '2026-02-30T01:30:00Z', '2026-12-04T25:00:00Z', '2026-12-04T24:00:00Z']) {
    it(`fails closed for invalid scheduleTime ${invalid}`, async () => {
      const seed = initial();
      const db = mockDb(seed);
      await assert.rejects(scheduled.run({ scheduleTime: invalid }), /Invalid Scheduler/);
      assert.deepEqual(db.store, seed);
      assert.equal(logs.at(-1).data.result, 'failed');
    });
  }

  for (const invalid of [undefined, null, '', '2026-02-30', '2026-1-1', 20261204]) {
    it(`fails closed for invalid control date ${invalid}`, async () => {
      const seed = { ...initial(), [CONTROL]: { lastCompletedDate: invalid } };
      const db = mockDb(seed);
      await assert.rejects(scheduled.run(event()), /Invalid lastCompletedDate/);
      assert.deepEqual(db.store, seed);
      assert.equal(db.committedWrites.length, 0);
    });
  }
});
