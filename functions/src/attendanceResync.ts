import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { db } from './config';

const TIME_ZONE = 'Asia/Kolkata';
const REWIND_SECONDS = 45 * 24 * 60 * 60;
const CHECKPOINT_PATHS = ['syncState/attendance', 'syncState/attendance_MGPARTNER2'];
const CONTROL_PATH = 'scheduledFunctionState/attendanceResync';

function validDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function executionDate(scheduleTime: string): string {
  if (typeof scheduleTime !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(scheduleTime)) {
    throw new Error('Invalid Scheduler scheduleTime: expected an RFC3339 timestamp');
  }
  const date = new Date(scheduleTime);
  if (!validDateKey(scheduleTime.slice(0, 10)) || !Number.isFinite(date.getTime())) {
    throw new Error('Invalid Scheduler scheduleTime');
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value;
  const key = `${part('year')}-${part('month')}-${part('day')}`;
  if (!validDateKey(key)) throw new Error('Invalid Scheduler execution date');
  return key;
}

export const resyncAttendanceCheckpoints = onSchedule({
  schedule: '0 7 * * *',
  timeZone: TIME_ZONE,
  region: 'us-central1',
  maxInstances: 1,
  concurrency: 1,
  timeoutSeconds: 120,
  retryCount: 3,
  maxRetrySeconds: 3600,
  minBackoffSeconds: 60,
  maxBackoffSeconds: 300,
  maxDoublings: 2,
}, async (event) => {
  const context = {
    functionName: 'resyncAttendanceCheckpoints',
    scheduleTime: event.scheduleTime,
    jobName: event.jobName ?? null,
    executedAt: new Date().toISOString(),
    executionDate: '',
  };
  try {
    context.executionDate = executionDate(event.scheduleTime);
    logger.info('Attendance checkpoint resync started', { ...context, result: 'started' });
    const outcome = await db.runTransaction(async (transaction) => {
      const controlRef = db.doc(CONTROL_PATH);
      const control = await transaction.get(controlRef);
      const lastCompletedDate: unknown = control.get('lastCompletedDate');
      if (control.exists && !validDateKey(lastCompletedDate)) {
        throw new Error(`Invalid lastCompletedDate in ${CONTROL_PATH}`);
      }
      if (typeof lastCompletedDate === 'string' && lastCompletedDate >= context.executionDate) {
        return { result: 'skipped', lastCompletedDate };
      }
      const refs = CHECKPOINT_PATHS.map((path) => db.doc(path));
      const snapshots = await transaction.getAll(...refs);
      const checkpoints = snapshots.map((snapshot) => {
        if (!snapshot.exists) throw new Error(`Missing checkpoint ${snapshot.ref.path}`);
        const previous: unknown = snapshot.get('lastLogDate');
        if (!(previous instanceof Timestamp)) {
          throw new Error(`Invalid lastLogDate timestamp in ${snapshot.ref.path}`);
        }
        const validated = new Timestamp(previous.seconds, previous.nanoseconds);
        const next = new Timestamp(validated.seconds - REWIND_SECONDS, validated.nanoseconds);
        return { path: snapshot.ref.path, previous: validated, next };
      });
      checkpoints.forEach((checkpoint, index) => {
        transaction.update(refs[index], { lastLogDate: checkpoint.next });
      });
      transaction.set(controlRef, {
        lastCompletedDate: context.executionDate,
        scheduleTime: event.scheduleTime,
        completedAt: FieldValue.serverTimestamp(),
        checkpoints,
      });
      return {
        result: 'completed',
        checkpoints: checkpoints.map(({ path, previous, next }) => ({
          path,
          previous: { seconds: previous.seconds, nanoseconds: previous.nanoseconds },
          next: { seconds: next.seconds, nanoseconds: next.nanoseconds },
        })),
      };
    });
    logger.info('Attendance checkpoint resync finished', { ...context, ...outcome });
  } catch (error) {
    logger.error('Attendance checkpoint resync failed', {
      ...context,
      result: 'failed',
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    throw error;
  }
});
