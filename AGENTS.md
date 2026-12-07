# AllMed HRMS — Project Notes

## Permissions model

Authorization is direct per-user: `users/{uid}.permissions` is the only module/action
source. `roleId`/designation are identity + administrative + branch-scope metadata only.
`firestore.rules`, `functions/src/permissions.ts`, and `src/permissions/hasPermission.ts`
must stay consistent. Migration script: `functions/scripts/migrate-rbac.js`
(`--dry-run` supported; idempotent via `permissionMigrationVersion: 1`).

## Attendance: multiple same-day shifts

An employee may hold several shifts on one day when their time windows do not
overlap. Validation (`assertNoOverlap` in `functions/src/shiftAssignments.ts`
and `conflictingShiftAssignments` in `src/utils/shiftAssignments.ts`) blocks
overlapping date ranges only when shift times also overlap.

Attendance semantics (shared helpers in `src/utils/shiftAttendance.ts`):
- Punches are paired into in→out sessions; each session is attributed to the
  same-day shift whose start is nearest the session's first IN (orphan OUTs →
  nearest shift end). Each shift requires its own punches.
- Daily records are one row per (employee, date, shift) — RawPunchesPage,
  `getDailyReportData`, and `getMonthlyReportData` all follow this.
- An out-punch belongs to the previous day when that day had a night shift
  whose end (+2h grace) covers the punch time.
- Change-shift-for-a-date resolves ambiguity via `sourceShiftId` (the
  EmployeesPage modal asks which assignment to change when >1 covers the day).

## Scheduled attendance checkpoint resync

- `resyncAttendanceCheckpoints` rewinds both biometric `syncState` checkpoints by
  3,888,000 seconds at 07:00 Asia/Kolkata daily. It does not run the biometric sync.
- `scheduledFunctionState/attendanceResync` is the transactional daily high-water
  mark; preserve it to prevent repeated subtraction. Older dates are skipped.
- Unit verification: `npm --prefix functions run test:attendance-resync`.
- Real transaction verification (after building functions):
  `firebase emulators:exec --only firestore --project demo-allmed-attendance-resync "node --test functions/scripts/attendanceResync.emulator.test.js"`.
  Tests use isolated randomized demo projects and require a local emulator and
  Java 21. Compare against persisted timestamps: Firestore truncates stored
  nanoseconds to microsecond precision.
- Build before targeted deployment: `npm --prefix functions run build`, then
  `firebase deploy --only functions:resyncAttendanceCheckpoints --project allmed-hrms`.
  Do not manually trigger the production job just to test deployment.

## Known security debt (tracked, pre-existing — not rollout blockers)

1. **`whatsapp_conversations` / `whatsapp_messages` rules are permissive** —
   `firestore.rules` allows any authenticated user read+write on both collections.
   Tighten to permission-gated (e.g. `dms.whatsappMessenger`) when prioritized.
2. **Webhook POST lacks `X-Hub-Signature-256` verification** —
   `functions/src/webhook.ts` verifies the GET handshake via `hub.verify_token` but
   does not validate the POST body signature. Add HMAC verification against the Meta
   app secret when prioritized.

## Infrastructure debt

- `functions/package.json` pins `firebase-functions@4.9.0` — upgrade to >=5.1.0
  (breaking changes; needed for newest Extensions features).
- `functions.config()` / Runtime Config API deprecated — migrate to `params`
  before March 2027 (`firebase functions:config:export` to start).
- Frontend bundle ~2.5 MB exceeds PWA precache limit — code-split if PWA caching
  matters.
