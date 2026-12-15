import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import os from 'os';
import logger from '../logger';

// ── Setup ─────────────────────────────────────────────────────────────────────
// Default: %APPDATA%\velomate on Windows, ~/velomate elsewhere (no dot: kept as it is, existing
// installs such as the Pi have their data there). Outside the project so git clean never touches it.
const defaultDataDir = path.join(process.env.APPDATA ?? os.homedir(), 'velomate');

const dbFilePath = process.env.VELOMATE_DB_PATH
  ? path.resolve(process.env.VELOMATE_DB_PATH)
  : path.join(defaultDataDir, 'velomate.db');

export const dataDir = path.dirname(dbFilePath);
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

// better-sqlite3's .node binary is built against one specific Node ABI at a time.
// Switching between `npm run dev`/`npm start` (system Node) and `npm run electron:dev`/
// `electron:build` (Electron's bundled Node) without rebuilding in between fails here
// with a cryptic ERR_DLOPEN_FAILED — turn it into an actionable message instead.
let db: Database.Database;
try {
  db = new Database(dbFilePath);
} catch (err: any) {
  if (err?.code === 'ERR_DLOPEN_FAILED' && /NODE_MODULE_VERSION/.test(err.message ?? '')) {
    console.error(
      '\n❌ better-sqlite3 was built for a different Node runtime than the one now running it.\n' +
      '   Fix depends on how you just started the app:\n' +
      '     • Plain Node (`npm run dev` / `npm run build` / `npm start`)      → run `npm rebuild better-sqlite3` inside backend/\n' +
      '     • Electron   (`npm run electron:dev` / `npm run electron:build`) → run `npm run electron:rebuild` from the repo root\n' +
      '   See the "better-sqlite3" gotcha in CLAUDE.md for details.\n'
    );
    process.exit(1);
  }
  throw err;
}

// WAL mode — better concurrent read performance
db.pragma('journal_mode = WAL');

// ── Schema migration: drop tables carrying the old JSON-blob shape ────────────
// Zones (profile/analysis) and per-activity zone seconds are fixed-shape data
// (5 zones × min/max, 5 zones × seconds) — normalized into real columns below
// instead of TEXT-encoded JSON. `devices` was dead (no reads/writes anywhere,
// no route) and is dropped outright. Old data is disposable, so a one-time
// DROP + recreate is simpler than an in-place ALTER migration.
const hasColumn = (table: string, column: string): boolean => {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return cols.some(c => c.name === column);
};
if (hasColumn('activities', 'timeInZones')) db.exec('DROP TABLE activities');
if (hasColumn('analysis', 'suggestedZones')) db.exec('DROP TABLE analysis');
if (hasColumn('profile', 'zones')) db.exec('DROP TABLE profile');
db.exec('DROP TABLE IF EXISTS devices');

// ── Schema ────────────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS activities (
    activityId    TEXT    PRIMARY KEY,
    name          TEXT,
    type          TEXT,
    startTime     TEXT,
    distanceKm    REAL    DEFAULT 0,
    durationMinutes INTEGER DEFAULT 0,
    averageHr     INTEGER DEFAULT 0,
    maxHr         INTEGER DEFAULT 0,
    averagePower  INTEGER DEFAULT 0,
    maxPower      INTEGER DEFAULT 0,
    z1Sec         INTEGER DEFAULT NULL,
    z2Sec         INTEGER DEFAULT NULL,
    z3Sec         INTEGER DEFAULT NULL,
    z4Sec         INTEGER DEFAULT NULL,
    z5Sec         INTEGER DEFAULT NULL,
    perceivedExertion     INTEGER DEFAULT NULL,
    feelingAfterExercise  INTEGER DEFAULT NULL,
    fetchedAt     TEXT    DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS analysis (
    id                        INTEGER PRIMARY KEY CHECK (id = 1),
    totalCyclingRides         INTEGER,
    maxRecordedHr             INTEGER,
    estimatedMaxHr            INTEGER,
    estimatedLthr             INTEGER,
    averageRideDurationMinutes INTEGER,
    z1min INTEGER, z1max INTEGER,
    z2min INTEGER, z2max INTEGER,
    z3min INTEGER, z3max INTEGER,
    z4min INTEGER, z4max INTEGER,
    z5min INTEGER, z5max INTEGER,
    updatedAt                 TEXT    DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS profile (
    id               INTEGER PRIMARY KEY CHECK (id = 1),
    maxHr            INTEGER,
    lthr             INTEGER,
    z1min INTEGER, z1max INTEGER,
    z2min INTEGER, z2max INTEGER,
    z3min INTEGER, z3max INTEGER,
    z4min INTEGER, z4max INTEGER,
    z5min INTEGER, z5max INTEGER,
    hasCustomOverrides INTEGER DEFAULT 0,
    lastUpdated      TEXT    DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS recommendation (
    id               INTEGER PRIMARY KEY CHECK (id = 1),
    workoutType      TEXT,
    reason           TEXT,
    priority         TEXT,
    weeklyPlan       TEXT,
    nextWeekOverview TEXT,
    nextWeekFocus    TEXT,
    loadAssessment   TEXT,
    generatedAt      TEXT
  );

  -- How the athlete feels on a given day, said in their own words rather than inferred
  -- from a ride. Date is the primary key: one standing answer per day, which re-submitting
  -- updates — a check-in is a present-tense statement and they are allowed to change it.
  CREATE TABLE IF NOT EXISTS daily_checkin (
    date      TEXT    PRIMARY KEY,
    feeling   INTEGER NOT NULL,
    note      TEXT,
    createdAt TEXT,
    updatedAt TEXT
  );

  CREATE TABLE IF NOT EXISTS free_suggestion (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    workoutType         TEXT,
    reason              TEXT,
    priority            TEXT,
    coachNote           TEXT,
    structure           TEXT,
    loadAssessment      TEXT,
    status              TEXT    NOT NULL DEFAULT 'open',
    generatedAt         TEXT,
    syncedAt            TEXT,
    syncedForDate       TEXT,
    completedDate       TEXT,
    completedActivityId TEXT,
    executionScore      INTEGER,
    executionNote       TEXT
  );

  CREATE TABLE IF NOT EXISTS planned_route (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT    NOT NULL,
    description     TEXT,
    type            TEXT    NOT NULL,
    status          TEXT    NOT NULL DEFAULT 'suggested',
    targetKm        REAL,
    distanceKm      REAL,
    elevationUp     INTEGER,
    elevationDown   INTEGER,
    durationMin     INTEGER,
    durationSource  TEXT,
    startLat        REAL,
    startLng        REAL,
    startLabel      TEXT,
    geometry        TEXT    NOT NULL,
    highlights      TEXT    NOT NULL,
    surfaces        TEXT,
    highlightCount  INTEGER,
    highlightsPer10Km REAL,
    generatedAt     TEXT,
    savedAt         TEXT,
    garminCourseId  TEXT,
    garminSyncedAt  TEXT,
    source          TEXT,
    router          TEXT,
    garminShare     REAL
  );
`);

// planned_route existed for a day without garminShare (routes were drawn by one engine then).
if (!hasColumn('planned_route', 'garminShare')) {
  db.exec('ALTER TABLE planned_route ADD COLUMN garminShare REAL');
}
// The route's via points (what its line was routed through), for hand editing.
if (!hasColumn('planned_route', 'waypoints')) {
  db.exec('ALTER TABLE planned_route ADD COLUMN waypoints TEXT');
}
if (!hasColumn('planned_route', 'newShare')) {
  db.exec('ALTER TABLE planned_route ADD COLUMN newShare REAL');
}
// The surface per point of the stored line, one letter each (see SurfaceLine in route.service.ts).
if (!hasColumn('planned_route', 'surfaceLine')) {
  db.exec('ALTER TABLE planned_route ADD COLUMN surfaceLine TEXT');
}
// 1 when Komoot's surface and way types cover the whole stored line (singletrack included):
// a line Komoot drew alone, or one Komoot followed afterwards (fillSurfaceLine()).
if (!hasColumn('planned_route', 'surfaceChecked')) {
  db.exec('ALTER TABLE planned_route ADD COLUMN surfaceChecked INTEGER NOT NULL DEFAULT 0');
}

// A hand edit not yet confirmed: the route's line as it was when the edit began (JSON of a
// RouteLineUpdate). Done clears it, Cancel writes it back (route.service.ts, editing by hand).
if (!hasColumn('planned_route', 'editBase')) {
  db.exec('ALTER TABLE planned_route ADD COLUMN editBase TEXT');
}

// The training session a route was made for ("Match my training"): the plan's date (null in
// free mode) and the workout type. What lets the route and that day's workout go to Garmin together.
if (!hasColumn('planned_route', 'forSession')) {
  db.exec('ALTER TABLE planned_route ADD COLUMN forSession TEXT');
  db.exec('ALTER TABLE planned_route ADD COLUMN forDate TEXT');
}

// Rides that followed a saved route, recognised by their GPS track (linkRiddenRoutes() in
// route.service.ts). What brings a ridden route back to the route and to the coach.
// Coach scores of plan days, kept after the day leaves the stored plan (which holds 14 past
// days). The Coach's view compares the last 6 weeks with the months before; from the plan alone
// "before" was always empty in plan mode. One row per plan day, with the ride that completed it.
db.exec(`
  CREATE TABLE IF NOT EXISTS plan_score (
    date       TEXT PRIMARY KEY,
    activityId TEXT    NOT NULL,
    score      INTEGER NOT NULL
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS route_ride (
    routeId    INTEGER NOT NULL,
    activityId TEXT    NOT NULL,
    rideDate   TEXT    NOT NULL,
    overlap    REAL    NOT NULL,
    PRIMARY KEY (routeId, activityId)
  );
`);

// When a Komoot highlight was created and when someone last added a tip or photo to it: an old
// highlight nobody has touched in years may describe a path that is no longer there.
db.exec(`
  CREATE TABLE IF NOT EXISTS highlight_dates (
    id             INTEGER PRIMARY KEY,
    createdAt      TEXT,
    lastActivityAt TEXT,
    fetchedAt      TEXT NOT NULL
  );
`);

// Where a recorded ride went, for the route planner's adventure mode. One row per ride that
// was asked for; geometry is '[]' for a ride without GPS, so it is not asked for again.
db.exec(`
  CREATE TABLE IF NOT EXISTS activity_track (
    activityId TEXT PRIMARY KEY,
    geometry   TEXT NOT NULL,
    fetchedAt  TEXT
  );
`);

// Additive migration for installs whose `recommendation` table predates `nextWeekFocus` —
// existing plan data (weeklyPlan, etc.) must be preserved, so ALTER rather than drop+recreate.
if (!hasColumn('recommendation', 'nextWeekFocus')) {
  db.exec('ALTER TABLE recommendation ADD COLUMN nextWeekFocus TEXT');
}

// What this regeneration changed, and why. Additive for the same reason: existing plans
// must survive. An older row simply has no change record, which the UI renders as nothing.
if (!hasColumn('recommendation', 'changeNote')) {
  db.exec('ALTER TABLE recommendation ADD COLUMN changeNote TEXT');
}
if (!hasColumn('recommendation', 'changedEntries')) {
  db.exec('ALTER TABLE recommendation ADD COLUMN changedEntries TEXT');
}

// When a fallback model answered instead of the chosen one: JSON { used, wanted }, NULL when the
// chosen model did (or for rows written before this was recorded). Shown as a warning beside the result.
for (const table of ['recommendation', 'free_suggestion', 'planned_route']) {
  if (!hasColumn(table, 'aiFallback')) db.exec(`ALTER TABLE ${table} ADD COLUMN aiFallback TEXT`);
}
// What did not go as planned while a route was made (JSON RouteIssue[], NULL = nothing): shown
// in the opened route card next to the AI fallback note.
if (!hasColumn('planned_route', 'issues')) db.exec('ALTER TABLE planned_route ADD COLUMN issues TEXT');
// Made while the last Garmin sync had failed: JSON { lastSync } (the last sync that worked, or
// null), NULL when the rides were current. Shown on the plan / free card.
for (const table of ['recommendation', 'free_suggestion']) {
  if (!hasColumn(table, 'garminStale')) db.exec(`ALTER TABLE ${table} ADD COLUMN garminStale TEXT`);
}

// Power-meter figures beyond average/max. Additive: stored rides keep their RPE/feeling, and
// the next sync (365 days) fills these in. NULL = Garmin sent nothing, i.e. no power meter on
// that bike — never 0, which would read as "rode at zero watts".
if (!hasColumn('activities', 'normPower')) {
  db.exec('ALTER TABLE activities ADD COLUMN normPower INTEGER DEFAULT NULL');
}
if (!hasColumn('activities', 'max20MinPower')) {
  db.exec('ALTER TABLE activities ADD COLUMN max20MinPower INTEGER DEFAULT NULL');
}
// When Garmin was last asked for this ride's RPE / feeling (fetchAndStoreRecentFeedback()).
// Not in the upsert, so a sync never clears it.
if (!hasColumn('activities', 'feedbackCheckedAt')) {
  db.exec('ALTER TABLE activities ADD COLUMN feedbackCheckedAt TEXT DEFAULT NULL');
}

// ── Activities ────────────────────────────────────────────────────────────────
// UPSERT: on conflict, update all fields EXCEPT perceivedExertion/feelingAfterExercise —
// those are fetched via the detail endpoint separately and must not be overwritten by the
// bulk list sync (which never includes them).
const stmtUpsertActivity = db.prepare(`
  INSERT INTO activities
    (activityId, name, type, startTime, distanceKm, durationMinutes,
     averageHr, maxHr, averagePower, maxPower, normPower, max20MinPower,
     z1Sec, z2Sec, z3Sec, z4Sec, z5Sec,
     perceivedExertion, feelingAfterExercise, fetchedAt)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)
  ON CONFLICT(activityId) DO UPDATE SET
    name                = excluded.name,
    type                = excluded.type,
    startTime           = excluded.startTime,
    distanceKm          = excluded.distanceKm,
    durationMinutes     = excluded.durationMinutes,
    averageHr           = excluded.averageHr,
    maxHr               = excluded.maxHr,
    averagePower        = excluded.averagePower,
    maxPower            = excluded.maxPower,
    normPower           = excluded.normPower,
    max20MinPower       = excluded.max20MinPower,
    z1Sec               = excluded.z1Sec,
    z2Sec               = excluded.z2Sec,
    z3Sec               = excluded.z3Sec,
    z4Sec               = excluded.z4Sec,
    z5Sec               = excluded.z5Sec,
    fetchedAt           = excluded.fetchedAt
    -- perceivedExertion and feelingAfterExercise intentionally NOT updated here;
    -- they are set exclusively by updateActivityFeedback() after a detail fetch.
`);

const upsertManyActivities = db.transaction((activities: any[]) => {
  // Use a single timestamp for the entire batch — avoids per-row Date() calls and
  // stores a proper ISO 8601 string with Z suffix (SQLite CURRENT_TIMESTAMP omits the Z,
  // causing JavaScript to misparse it as local time instead of UTC).
  const now = new Date().toISOString();
  for (const a of activities) {
    const z = a.timeInZones;
    stmtUpsertActivity.run(
      String(a.activityId),
      a.name,
      a.type,
      a.startTime,
      a.distanceKm,
      a.durationMinutes,
      a.averageHr,
      a.maxHr,
      a.averagePower || 0,
      a.maxPower || 0,
      a.normPower || null,
      a.max20MinPower || null,
      z?.[0] ?? null,
      z?.[1] ?? null,
      z?.[2] ?? null,
      z?.[3] ?? null,
      z?.[4] ?? null,
      now
    );
  }
});

const stmtUpdateFeedback = db.prepare(`
  UPDATE activities SET perceivedExertion = ?, feelingAfterExercise = ? WHERE activityId = ?
`);

/** Set perceived exertion (raw Garmin 0–100) and feeling (raw 0–100) for one activity.
 *  Raw scale: directWorkoutRpe 0–100, directWorkoutFeel 0–100.
 *  Display: rpe / 10 → 1–10 Borg scale, feel / 25 + 1 → 1–5 feeling scale.
 *  Pass null for either value when not available. */
export const updateActivityFeedback = (
  activityId: string,
  perceivedExertion: number | null,
  feelingAfterExercise: number | null
): void => {
  stmtUpdateFeedback.run(perceivedExertion, feelingAfterExercise, activityId);
};

/** Remember the coach's score of plan days (see plan_score). */
export const rememberPlanScores = db.transaction((rows: Array<{ date: string; activityId: string; score: number }>) => {
  const stmt = db.prepare(`INSERT INTO plan_score (date, activityId, score) VALUES (?, ?, ?)
    ON CONFLICT(date) DO UPDATE SET activityId = excluded.activityId, score = excluded.score`);
  for (const r of rows) stmt.run(r.date, r.activityId, r.score);
});

/** Every remembered plan-day score: activityId → score. */
export const getPlanScoresByActivity = (): Map<string, number> =>
  new Map((db.prepare('SELECT activityId, score FROM plan_score').all() as Array<{ activityId: string; score: number }>)
    .map(r => [String(r.activityId), r.score]));

/** Garmin was asked for this ride's feedback just now (whatever it answered). */
export const markFeedbackChecked = (activityId: string): void => {
  db.prepare('UPDATE activities SET feedbackCheckedAt = ? WHERE activityId = ?').run(new Date().toISOString(), activityId);
};

/**
 * Remove rides that no longer exist in Garmin (findDeletedActivities()), with their GPS track and
 * their links to saved routes. Plan days they completed keep their status and score: those are
 * history the coach already judged, and a duplicate's twin usually completes the day anyway.
 */
export const deleteActivities = db.transaction((ids: string[]): number => {
  let removed = 0;
  for (const id of ids) {
    removed += db.prepare('DELETE FROM activities WHERE activityId = ?').run(id).changes;
    db.prepare('DELETE FROM activity_track WHERE activityId = ?').run(id);
    db.prepare('DELETE FROM route_ride WHERE activityId = ?').run(id);
  }
  return removed;
});

export const upsertActivities = (activities: any[]): void => {
  upsertManyActivities(activities);
};

export const getStoredActivities = (): any[] => {
  const rows = db.prepare('SELECT * FROM activities ORDER BY startTime DESC').all() as any[];
  return rows.map(({ z1Sec, z2Sec, z3Sec, z4Sec, z5Sec, ...rest }) => ({
    ...rest,
    timeInZones: z1Sec != null ? [z1Sec, z2Sec, z3Sec, z4Sec, z5Sec] : null
  }));
};

export const getActivityCount = (): number => {
  const row = db.prepare('SELECT COUNT(*) as count FROM activities').get() as { count: number };
  return row.count;
};

// ── HR zones (shared shape: z1..z5, each {min, max}) ───────────────────────────
// Both `profile` and `analysis` store the same fixed 5-zone structure as flat
// z{n}min/z{n}max columns — flattened for writes, reconstructed for reads.
const flattenZones = (zones: any): number[] => {
  const zs = zones || {};
  return ['z1', 'z2', 'z3', 'z4', 'z5'].flatMap(z => [zs[z]?.min ?? null, zs[z]?.max ?? null]);
};

const zonesFromRow = (row: any): Record<string, { min: number; max: number }> | null => {
  if (row.z1min == null) return null;
  return {
    z1: { min: row.z1min, max: row.z1max },
    z2: { min: row.z2min, max: row.z2max },
    z3: { min: row.z3min, max: row.z3max },
    z4: { min: row.z4min, max: row.z4max },
    z5: { min: row.z5min, max: row.z5max }
  };
};

// ── Analysis ──────────────────────────────────────────────────────────────────
export const upsertAnalysis = (analysis: any): void => {
  db.prepare(`
    INSERT OR REPLACE INTO analysis
      (id, totalCyclingRides, maxRecordedHr, estimatedMaxHr, estimatedLthr,
       averageRideDurationMinutes,
       z1min, z1max, z2min, z2max, z3min, z3max, z4min, z4max, z5min, z5max,
       updatedAt)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    analysis.totalCyclingRides,
    analysis.maxRecordedHr,
    analysis.estimatedMaxHr,
    analysis.estimatedLthr,
    analysis.averageRideDurationMinutes,
    ...flattenZones(analysis.suggestedZones),
    new Date().toISOString()
  );
};

export const getStoredAnalysis = (): any | null => {
  const row = db.prepare('SELECT * FROM analysis WHERE id = 1').get() as any;
  if (!row) return null;
  return {
    totalCyclingRides: row.totalCyclingRides,
    maxRecordedHr: row.maxRecordedHr,
    estimatedMaxHr: row.estimatedMaxHr,
    estimatedLthr: row.estimatedLthr,
    averageRideDurationMinutes: row.averageRideDurationMinutes,
    suggestedZones: zonesFromRow(row),
    updatedAt: row.updatedAt
  };
};

// ── Profile ───────────────────────────────────────────────────────────────────
export const upsertProfileDB = (profile: any): void => {
  db.prepare(`
    INSERT OR REPLACE INTO profile
      (id, maxHr, lthr,
       z1min, z1max, z2min, z2max, z3min, z3max, z4min, z4max, z5min, z5max,
       hasCustomOverrides, lastUpdated)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    profile.maxHr,
    profile.lthr,
    ...flattenZones(profile.zones),
    profile.hasCustomOverrides ? 1 : 0,
    new Date().toISOString()
  );
};

export const getStoredProfile = (): any | null => {
  const row = db.prepare('SELECT * FROM profile WHERE id = 1').get() as any;
  if (!row) return null;
  return {
    maxHr: row.maxHr,
    lthr: row.lthr,
    zones: zonesFromRow(row),
    hasCustomOverrides: !!row.hasCustomOverrides,
    lastUpdated: row.lastUpdated
  };
};

// ── Settings ──────────────────────────────────────────────────────────────────
export const getSetting = (key: string): string | null => {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
};

export const setSetting = (key: string, value: string): void => {
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
};

export const deleteSetting = (key: string): void => {
  db.prepare('DELETE FROM settings WHERE key = ?').run(key);
};

// ── Recommendation ────────────────────────────────────────────────────────────
export interface WorkoutStep {
  stepType: 'WarmUp' | 'Run' | 'Recovery' | 'Cooldown';
  durationSec: number;
  zone: 'z1' | 'z2' | 'z3' | 'z4' | 'z5';
  label: string;
}

export interface WorkoutStructure {
  totalMinutes: number;
  steps: WorkoutStep[];
}

/**
 * One future day whose workout type changed in the latest regeneration.
 *
 * Computed in TypeScript rather than asked of the model: a reactive plan is only
 * trustworthy if the list of what moved is exact. The model supplies the *reason*
 * (changeNote); it is never asked what it changed.
 */
export interface PlanChange {
  date: string;
  from: string;
  to:   string;
}

export interface PlanEntry {
  date: string;
  type: string;
  reason: string;
  status: 'planned' | 'completed' | 'skipped' | 'auto-skipped';
  structure?: WorkoutStructure | null;
  executionScore?: number | null;   // 0-100, AI-generated quality score
  executionNote?: string | null;    // 1-sentence AI explanation of the score
}

/** Why one AI attempt gave nothing usable (see aiFailReason() in gemini.service.ts). */
export type AiFailReason = 'quota' | 'busy' | 'timeout' | 'refused' | 'unreachable' | 'cut-off' | 'empty' | 'unreadable' | 'unusable';
export interface AiFailure { model: string; reason: AiFailReason }

/**
 * A result an AI fallback model wrote: the model that answered and the one the athlete chose, and
 * what went wrong before that, attempt by attempt (absent on rows stored before it was recorded).
 * `used: 'none'` (routes): no answer was usable and code did the AI's part.
 */
export interface AiFallback { used: string; wanted: string; failed?: AiFailure[] }

const parseAiFallback = (raw: unknown): AiFallback | null => {
  if (typeof raw !== 'string') return null;
  try {
    const v = JSON.parse(raw);
    if (typeof v?.used !== 'string' || typeof v?.wanted !== 'string') return null;
    const failed = Array.isArray(v.failed)
      ? v.failed.filter((f: any) => typeof f?.model === 'string' && typeof f?.reason === 'string')
      : undefined;
    return { used: v.used, wanted: v.wanted, ...(failed ? { failed } : {}) };
  } catch { return null; }
};

export const upsertRecommendation = (rec: {
  workoutType: string;
  reason: string;
  priority: string;
  weeklyPlan: PlanEntry[];
  nextWeekFocus: string | null;
  changeNote: string | null;
  changedEntries: PlanChange[];
  loadAssessment: object;
  aiFallback?: AiFallback | null;
  garminStale?: GarminStale | null;
}): void => {
  db.prepare(`
    INSERT OR REPLACE INTO recommendation
      (id, workoutType, reason, priority, weeklyPlan, nextWeekOverview, nextWeekFocus,
       changeNote, changedEntries, loadAssessment, generatedAt, aiFallback, garminStale)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    rec.workoutType,
    rec.reason,
    rec.priority,
    JSON.stringify(rec.weeklyPlan),
    null,
    rec.nextWeekFocus,
    rec.changeNote,
    JSON.stringify(rec.changedEntries),
    JSON.stringify(rec.loadAssessment),
    new Date().toISOString(),
    rec.aiFallback ? JSON.stringify(rec.aiFallback) : null,
    rec.garminStale ? JSON.stringify(rec.garminStale) : null
  );
};

/** A result made while Garmin could not be synced: when the rides were last fetched (null: never). */
export interface GarminStale { lastSync: string | null }
const parseGarminStale = (raw: unknown): GarminStale | null => {
  const v = parseJson<any>(raw, null);
  return v && typeof v === 'object' ? { lastSync: typeof v.lastSync === 'string' ? v.lastSync : null } : null;
};

export const getStoredRecommendation = (): any | null => {
  const row = db.prepare('SELECT * FROM recommendation WHERE id = 1').get() as any;
  if (!row) return null;
  try {
    return {
      workoutType:    row.workoutType,
      reason:         row.reason,
      priority:       row.priority,
      weeklyPlan:     JSON.parse(row.weeklyPlan     || '[]'),
      nextWeekFocus:  row.nextWeekFocus ?? null,
      changeNote:     row.changeNote ?? null,
      changedEntries: JSON.parse(row.changedEntries || '[]'),
      loadAssessment: JSON.parse(row.loadAssessment || 'null'),
      generatedAt:    row.generatedAt,
      aiFallback:     parseAiFallback(row.aiFallback),
      garminStale:    parseGarminStale(row.garminStale)
    };
  } catch (e) {
    logger.warn('[DB] getStoredRecommendation: JSON parse failed — returning null ' + JSON.stringify(e));
    return null;
  }
};

/** Update the status of a single plan entry identified by date. Returns true if found. */
export const updatePlanEntryStatus = (
  date: string,
  status: 'completed' | 'skipped' | 'auto-skipped'
): boolean => {
  const row = db.prepare('SELECT weeklyPlan FROM recommendation WHERE id = 1').get() as any;
  if (!row) return false;

  let plan: PlanEntry[];
  try {
    plan = JSON.parse(row.weeklyPlan || '[]');
  } catch {
    logger.warn('[DB] updatePlanEntryStatus: weeklyPlan JSON parse failed');
    return false;
  }
  const idx = plan.findIndex(e => e.date === date);
  if (idx === -1) return false;

  plan[idx].status = status;
  db.prepare('UPDATE recommendation SET weeklyPlan = ? WHERE id = 1').run(JSON.stringify(plan));
  return true;
};

/** Swap the dates of two plan entries. Used for "move to today" reschedule.
 *  Keeps all other entry properties (type, reason, structure) intact. */
export const swapPlanEntryDates = (date1: string, date2: string): boolean => {
  const row = db.prepare('SELECT weeklyPlan FROM recommendation WHERE id = 1').get() as any;
  if (!row) return false;

  let plan: PlanEntry[];
  try {
    plan = JSON.parse(row.weeklyPlan || '[]');
  } catch {
    logger.warn('[DB] swapPlanEntryDates: weeklyPlan JSON parse failed');
    return false;
  }
  const idx1 = plan.findIndex(e => e.date === date1);
  const idx2 = plan.findIndex(e => e.date === date2);
  if (idx1 === -1 || idx2 === -1) return false;

  // Swap only the date fields; everything else (type, reason, structure, status) stays
  plan[idx1].date = date2;
  plan[idx2].date = date1;

  // Re-sort chronologically so the array stays in order
  plan.sort((a, b) => a.date.localeCompare(b.date));

  db.prepare('UPDATE recommendation SET weeklyPlan = ? WHERE id = 1').run(JSON.stringify(plan));
  return true;
};

// ── Daily check-ins ───────────────────────────────────────────────────────────
// The one signal that does not require riding. Everything else Velomate knows about an
// athlete's state is attached to an activity, which leaves every rest day — and every bad
// night before one — completely silent.

export interface DailyCheckin {
  date:      string;   // YYYY-MM-DD, local
  feeling:   number;   // 1 = exhausted … 5 = strong (same scale as post-ride feeling)
  note:      string | null;
  updatedAt: string;
}

/** Record (or correct) how the athlete feels on a given day. */
export const upsertCheckin = (date: string, feeling: number, note: string | null): void => {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO daily_checkin (date, feeling, note, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(date) DO UPDATE SET
      feeling   = excluded.feeling,
      note      = excluded.note,
      updatedAt = excluded.updatedAt
  `).run(date, feeling, note, now, now);
};

export const getCheckin = (date: string): DailyCheckin | null => {
  const row = db.prepare('SELECT * FROM daily_checkin WHERE date = ?').get(date) as any;
  if (!row) return null;
  return { date: row.date, feeling: row.feeling, note: row.note ?? null, updatedAt: row.updatedAt };
};

/**
 * Remove a day's check-in entirely, putting that day back to "never answered".
 * Distinct from setting it to 3/Normal: a cleared day carries no information at all, which
 * is exactly what CHECKIN_NOTES tells the model to infer nothing from.
 * Returns whether a row was actually removed.
 */
export const deleteCheckin = (date: string): boolean => {
  const info = db.prepare('DELETE FROM daily_checkin WHERE date = ?').run(date);
  return info.changes > 0;
};

/** Most recent check-ins, newest first. */
/** Every check-in on or after `from` (YYYY-MM-DD), oldest first. For the Trend card's feel row. */
export const getCheckinsSince = (from: string): DailyCheckin[] => {
  const rows = db.prepare('SELECT * FROM daily_checkin WHERE date >= ? ORDER BY date ASC').all(from) as any[];
  return rows.map(r => ({ date: r.date, feeling: r.feeling, note: r.note ?? null, updatedAt: r.updatedAt }));
};

export const getRecentCheckins = (limit = 10): DailyCheckin[] => {
  const rows = db.prepare('SELECT * FROM daily_checkin ORDER BY date DESC LIMIT ?').all(limit) as any[];
  return rows.map(r => ({ date: r.date, feeling: r.feeling, note: r.note ?? null, updatedAt: r.updatedAt }));
};

// ── Free training suggestions ─────────────────────────────────────────────────
// Free training mode replaces the fixed 14-day plan with a single, dateless "next
// workout" suggestion. Suggestions live in their OWN table rather than in the
// `recommendation` row, so toggling the mode never destroys the weekly plan —
// switch back and the plan (and its execution history) is still there.
//
// Lifecycle of a row:
//   open       → generated, not yet acted on
//   synced     → uploaded + scheduled to Garmin on the date the button was pressed
//   completed  → a ride was matched to it (scored by the AI on the next generation)
//   dismissed  → user explicitly asked for a different suggestion
//   superseded → the athlete asked for a different one (refresh) before syncing it
//   expired    → replaced by an automatic regeneration (staleness, a new ride, a check-in).
//                NOT a rejection — the athlete never saw a decision to make. Keeping this
//                apart from superseded matters because the prompt reads non-compliance as a
//                signal to stop offering that workout type. Left out of the prompt
//                altogether (see getFreeSuggestionHistory's excludeExpired).

export type FreeSuggestionStatus =
  | 'open' | 'synced' | 'completed' | 'dismissed' | 'superseded' | 'expired';

export interface FreeSuggestion {
  id: number;
  workoutType: string;
  reason: string;
  priority: string;
  coachNote: string | null;
  structure: WorkoutStructure | null;
  loadAssessment: any | null;
  status: FreeSuggestionStatus;
  generatedAt: string;
  syncedAt: string | null;
  syncedForDate: string | null;
  completedDate: string | null;
  completedActivityId: string | null;
  executionScore: number | null;
  executionNote: string | null;
  /** Set when a fallback model wrote this suggestion instead of the chosen one. */
  aiFallback: AiFallback | null;
  /** Made while the last Garmin sync had failed (see GarminStale), else null. */
  garminStale: GarminStale | null;
}

const freeRowToSuggestion = (row: any): FreeSuggestion | null => {
  if (!row) return null;
  try {
    return {
      id:                  row.id,
      workoutType:         row.workoutType,
      reason:              row.reason,
      priority:            row.priority,
      coachNote:           row.coachNote ?? null,
      structure:           row.structure ? JSON.parse(row.structure) : null,
      loadAssessment:      row.loadAssessment ? JSON.parse(row.loadAssessment) : null,
      status:              row.status,
      generatedAt:         row.generatedAt,
      syncedAt:            row.syncedAt ?? null,
      syncedForDate:       row.syncedForDate ?? null,
      completedDate:       row.completedDate ?? null,
      completedActivityId: row.completedActivityId ?? null,
      executionScore:      row.executionScore ?? null,
      executionNote:       row.executionNote ?? null,
      aiFallback:          parseAiFallback(row.aiFallback),
      garminStale:         parseGarminStale(row.garminStale)
    };
  } catch (e) {
    logger.warn('[DB] freeRowToSuggestion: JSON parse failed — skipping row ' + JSON.stringify(e));
    return null;
  }
};

export const getFreeSuggestionById = (id: number): FreeSuggestion | null =>
  freeRowToSuggestion(db.prepare('SELECT * FROM free_suggestion WHERE id = ?').get(id) as any);

/** The suggestion the athlete is currently looking at: newest row still open or synced. */
export const getCurrentFreeSuggestion = (): FreeSuggestion | null => {
  const row = db.prepare(
    `SELECT * FROM free_suggestion WHERE status IN ('open', 'synced') ORDER BY id DESC LIMIT 1`
  ).get() as any;
  return freeRowToSuggestion(row);
};

/**
 * Past suggestions (everything that is no longer current), newest first.
 *
 * `excludeExpired` is for the AI prompt. An expired row is an automatic regeneration that
 * replaced an untouched suggestion, so it says nothing about the athlete — and because one
 * expires every day the athlete does not ride, a once-a-week rider's history window filled
 * up entirely with them, pushing every ridden and scored suggestion out of the prompt.
 */
export const getFreeSuggestionHistory = (limit = 10, excludeExpired = false): FreeSuggestion[] => {
  const rows = db.prepare(
    `SELECT * FROM free_suggestion
       WHERE status NOT IN ('open', 'synced'${excludeExpired ? ", 'expired'" : ''})
       ORDER BY id DESC LIMIT ?`
  ).all(limit) as any[];
  return rows.map(freeRowToSuggestion).filter((s): s is FreeSuggestion => s !== null);
};

/**
 * Store a freshly generated suggestion, retiring any still-current one first.
 *
 * A synced suggestion that was never ridden becomes 'dismissed' — it sat on the athlete's
 * watch and they moved on, which is the free-mode equivalent of an auto-skip. An unsynced
 * one becomes 'superseded' when the athlete asked for something else, and 'expired' when
 * the app regenerated by itself. That distinction is not cosmetic: the prompt treats
 * repeated rejection of a workout type as a reason to stop offering it, so recording an
 * automatic refresh as a rejection teaches the AI something that never happened.
 */
export const insertFreeSuggestion = (s: {
  workoutType: string;
  reason: string;
  priority: string;
  coachNote: string | null;
  structure: WorkoutStructure | null;
  loadAssessment: any;
  aiFallback?: AiFallback | null;
  garminStale?: GarminStale | null;
}, rejectedIds: number[] = []): number => {
  // The outgoing suggestion: 'dismissed' when it was synced and never ridden, 'superseded'
  // when the athlete asked for another one instead of it, else 'expired'.
  const insert = db.transaction(() => {
    const rejected = JSON.stringify(rejectedIds);
    db.prepare(
      `UPDATE free_suggestion
          SET status = CASE
                WHEN status = 'synced' THEN 'dismissed'
                WHEN id IN (SELECT value FROM json_each(?)) THEN 'superseded'
                ELSE 'expired' END
        WHERE status IN ('open', 'synced')`
    ).run(rejected);
    const info = db.prepare(`
      INSERT INTO free_suggestion
        (workoutType, reason, priority, coachNote, structure, loadAssessment, status, generatedAt, aiFallback, garminStale)
      VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)
    `).run(
      s.workoutType,
      s.reason,
      s.priority,
      s.coachNote,
      s.structure ? JSON.stringify(s.structure) : null,
      JSON.stringify(s.loadAssessment ?? null),
      new Date().toISOString(),
      s.aiFallback ? JSON.stringify(s.aiFallback) : null,
      s.garminStale ? JSON.stringify(s.garminStale) : null
    );
    return Number(info.lastInsertRowid);
  });
  return insert();
};

/** Stamp the sync: the date the button was pressed is what makes the workout traceable. */
export const markFreeSuggestionSynced = (id: number, syncedForDate: string): void => {
  db.prepare(
    `UPDATE free_suggestion SET status = 'synced', syncedAt = ?, syncedForDate = ? WHERE id = ?`
  ).run(new Date().toISOString(), syncedForDate, id);
};

export const markFreeSuggestionCompleted = (
  id: number,
  completedDate: string,
  activityId: string | null
): void => {
  db.prepare(
    `UPDATE free_suggestion SET status = 'completed', completedDate = ?, completedActivityId = ? WHERE id = ?`
  ).run(completedDate, activityId, id);
};

export const markFreeSuggestionDismissed = (id: number): void => {
  db.prepare(`UPDATE free_suggestion SET status = 'dismissed' WHERE id = ?`).run(id);
};

/** Undo a dismissal whose replacement the athlete cancelled: the suggestion is current again. */
export const restoreDismissedFreeSuggestion = (id: number, status: 'open' | 'synced'): void => {
  db.prepare(`UPDATE free_suggestion SET status = ? WHERE id = ? AND status = 'dismissed'`).run(status, id);
};

/** Apply an AI execution score to a past suggestion. Never overwrites an existing score. */
export const setFreeSuggestionScore = (id: number, score: number, note: string | null): void => {
  db.prepare(
    `UPDATE free_suggestion SET executionScore = ?, executionNote = ? WHERE id = ? AND executionScore IS NULL`
  ).run(score, note, id);
};

/** Suggestions still awaiting an AI quality score (completed but unscored), newest first. */
export const getUnscoredFreeSuggestions = (limit = 5): FreeSuggestion[] => {
  const rows = db.prepare(
    `SELECT * FROM free_suggestion
       WHERE status = 'completed' AND executionScore IS NULL
       ORDER BY id DESC LIMIT ?`
  ).all(limit) as any[];
  return rows.map(freeRowToSuggestion).filter((s): s is FreeSuggestion => s !== null);
};

// ── Route planner ────────────────────────────────────────────────────────────

export type RouteType = 'road' | 'gravel' | 'mtb';
/** 'suggested' rows are the current batch and are replaced by the next one; 'saved' rows are kept. */
export type RouteStatus = 'suggested' | 'saved';

export interface RouteHighlight {
  id: number;
  name: string;
  kind: 'point' | 'segment';
  sport: string;
  lat: number;
  lng: number;
  /** Where along the route it is passed. */
  atKm: number;
  lengthKm: number;
  imageUrl: string | null;
  /** True when the AI built the route around it; false when the route merely passes it. */
  chosen: boolean;
  /** Other highlights within 500 m and within 1.5 km of it. Absent on routes made before this was measured. */
  close?: number;
  around?: number;
}

export interface RouteEffort {
  level: 'easy' | 'moderate' | 'hard' | 'very-hard';
  /** The athlete's median and longest ride lately (minutes), what the level is measured against. */
  typicalMin: number | null;
  longestMin: number | null;
  /** How many recent rides those come from; 0 means the level is by the route alone. */
  rides: number;
}

/**
 * How a route fits the session the coach has planned next: by riding time against the session's
 * length. Computed when routes are read, never stored, and never sent to the coach.
 */
export interface RouteTrainingFit {
  /** null: there is a session, but no length to compare with. */
  level: 'good' | 'close' | 'poor' | null;
  text: string;
}

export interface PlannedRoute {
  id: number;
  name: string;
  description: string | null;
  type: RouteType;
  status: RouteStatus;
  targetKm: number | null;
  distanceKm: number;
  elevationUp: number;
  elevationDown: number;
  durationMin: number | null;
  /** 'athlete' = from the athlete's own average speed on this kind of ride, 'typical' = a usual speed for the bike type. */
  durationSource: 'athlete' | 'typical' | null;
  /** How hard the route is for this athlete now. Computed when routes are read, never stored. */
  effort?: RouteEffort;
  /** How it fits the next planned session; absent without a plan (or while training is paused). */
  trainingFit?: RouteTrainingFit;
  /** 'ai' = built by the AI around highlights it chose, 'garmin' = one of Garmin's own popular loops. */
  /** 'import': brought in by the athlete, from a Garmin course or a GPX file. */
  source: 'ai' | 'garmin' | 'highlights' | 'import';
  /** Whose routing drew the line: Garmin's popularity routing, Komoot's, or 'mixed' when each stretch was taken from the one that passed more highlights. */
  router: 'garmin' | 'komoot' | 'mixed';
  /** Share of the line's length (0..1) drawn by Garmin's popularity routing. */
  garminShare: number;
  /** Share of the line (0..1) the athlete has not ridden before, or null when no ridden tracks are known. */
  newShare: number | null;
  start: { lat: number; lng: number; label: string | null };
  /** [lat, lng, altitude] per point. */
  geometry: Array<[number, number, number]>;
  highlights: RouteHighlight[];
  surfaces: Record<string, number> | null;
  highlightCount: number;
  highlightsPer10Km: number;
  generatedAt: string | null;
  savedAt: string | null;
  garminCourseId: string | null;
  garminSyncedAt: string | null;
  /**
   * The points the line is routed through, in riding order ([lat, lng], on the line). Hand
   * editing hangs the route on these, as Garmin's course editor does: a drag reroutes only
   * between the two around it. Empty on routes made before they were kept; withEstimates()
   * derives them then.
   */
  waypoints: Array<[number, number]>;
  /**
   * The surface of the stretch starting at each point of `geometry`, one letter per point
   * (p paved, c cobbles, g gravel, t unpaved, s singletrack, u unknown), or null when not known.
   */
  surfaceLine: string | null;
  /**
   * Whether `surfaceLine` is Komoot's for the whole line, way types included (so singletrack
   * shows). False for lines Garmin drew (part of): they are followed by Komoot when opened.
   */
  surfaceChecked?: boolean;
  /**
   * Whether Komoot's MTB trails (highlights filed under `mtb_park`) were laid over that surface:
   * Komoot's way types call many of them a path. Stored as level 2 of the `surfaceChecked` column.
   */
  trailsChecked?: boolean;
  /** The session it was made for with "Match my training": workout type, and the plan's date (null in free mode). */
  forSession?: string | null;
  forDate?: string | null;
  /** Set when the AI's part (picking the highlights, reading a rework wish) was answered by a fallback model. */
  aiFallback?: AiFallback | null;
  /** What did not go as planned while it was made (a service that did not answer). Empty or absent: nothing. */
  issues?: RouteIssue[];
  /** Rides that followed it (on read, from route_ride), newest first. */
  rides?: RouteRide[];
}

/**
 * Something that did not go as planned while a route was made, shown on the route (texts in the
 * frontend's utils/routes.ts, ROUTE_ISSUE_TEXT):
 *   komoot-down     Komoot did not answer: Garmin's line throughout, no comparison for highlights and surface
 *   garmin-altitude Garmin's altitude did not answer for a mixed line: Komoot's own line throughout instead
 *   no-elevation    no altitude at all: climbing, riding time and the profile are missing
 *   no-highlights   Komoot's highlights could not be loaded (an import): none are listed
 *   type-guessed    Garmin did not say the course's bike type (an import): road assumed
 */
export type RouteIssue = 'komoot-down' | 'garmin-altitude' | 'no-elevation' | 'no-highlights' | 'type-guessed';
export const ROUTE_ISSUES: readonly RouteIssue[] = ['komoot-down', 'garmin-altitude', 'no-elevation', 'no-highlights', 'type-guessed'];

const parseIssues = (raw: unknown): RouteIssue[] =>
  [...new Set(parseJson<unknown[]>(raw, []).filter((x): x is RouteIssue => ROUTE_ISSUES.includes(x as RouteIssue)))];

/** A ride that followed a saved route, as the route card shows it. */
export interface RouteRide {
  activityId: string;
  date: string;
  minutes: number;
  distanceKm: number;
  rpe: number | null;
  feeling: number | null;
  /** The coach's execution score for that day's session, when there is one. */
  score: number | null;
  note: string | null;
  /** The session it was ridden as ("Threshold"), when the route was made for one and ridden that day. */
  asSession: string | null;
}

export type NewPlannedRoute = Omit<PlannedRoute, 'id' | 'status' | 'generatedAt' | 'savedAt' | 'garminCourseId' | 'garminSyncedAt' | 'rides'>;

const parseJson = <T>(raw: unknown, fallback: T): T => {
  if (typeof raw !== 'string') return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
};

const rowToRoute = (row: any): PlannedRoute | null => {
  if (!row) return null;
  const geometry = parseJson<Array<[number, number, number]>>(row.geometry, []);
  // A route without a line cannot be drawn, exported or ridden: treat the row as absent.
  if (!Array.isArray(geometry) || geometry.length < 2) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    type: row.type,
    status: row.status,
    targetKm: row.targetKm ?? null,
    distanceKm: row.distanceKm ?? 0,
    elevationUp: row.elevationUp ?? 0,
    elevationDown: row.elevationDown ?? 0,
    durationMin: row.durationMin ?? null,
    durationSource: row.durationSource ?? null,
    source: row.source === 'garmin' || row.source === 'highlights' || row.source === 'import' ? row.source : 'ai',
    router: row.router === 'garmin' || row.router === 'mixed' ? row.router : 'komoot',
    garminShare: Number.isFinite(row.garminShare) ? row.garminShare : (row.router === 'garmin' ? 1 : 0),
    newShare: Number.isFinite(row.newShare) ? row.newShare : null,
    waypoints: parseJson<Array<[number, number]>>(row.waypoints, []),
    // Only valid while it matches the line point for point.
    surfaceLine: typeof row.surfaceLine === 'string' && row.surfaceLine.length === geometry.length ? row.surfaceLine : null,
    surfaceChecked: row.surfaceChecked >= 1 && typeof row.surfaceLine === 'string' && row.surfaceLine.length === geometry.length,
    trailsChecked: row.surfaceChecked >= 2 && typeof row.surfaceLine === 'string' && row.surfaceLine.length === geometry.length,
    forSession: row.forSession ?? null,
    forDate: row.forDate ?? null,
    aiFallback: parseAiFallback(row.aiFallback),
    issues: parseIssues(row.issues),
    start: { lat: row.startLat, lng: row.startLng, label: row.startLabel ?? null },
    geometry,
    highlights: parseJson<RouteHighlight[]>(row.highlights, []),
    surfaces: parseJson<Record<string, number> | null>(row.surfaces, null),
    highlightCount: row.highlightCount ?? 0,
    highlightsPer10Km: row.highlightsPer10Km ?? 0,
    generatedAt: row.generatedAt ?? null,
    savedAt: row.savedAt ?? null,
    garminCourseId: row.garminCourseId ?? null,
    garminSyncedAt: row.garminSyncedAt ?? null
  };
};

// ── Ridden tracks ────────────────────────────────────────────────────────────

/**
 * The rides whose track need not be asked for: those that have one, and those that came back
 * empty less than a week ago. An empty answer is a ride without GPS, or an answer whose shape
 * was not understood (the endpoint is undocumented); asking again weekly costs a call per
 * such ride and lets the second case mend itself.
 */
export const getTrackedActivityIds = (): Set<string> => {
  const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  const rows = db.prepare(`SELECT activityId FROM activity_track WHERE geometry != '[]' OR fetchedAt > ?`).all(weekAgo) as Array<{ activityId: string }>;
  return new Set(rows.map(r => r.activityId));
};

/** Every stored track as [lat, lng] points; rides without GPS are left out. */
export const getActivityTracks = (): Array<Array<[number, number]>> =>
  (db.prepare(`SELECT geometry FROM activity_track WHERE geometry != '[]'`).all() as Array<{ geometry: string }>)
    .map(r => parseJson<Array<[number, number]>>(r.geometry, []))
    .filter(track => Array.isArray(track) && track.length > 1);

/** Changes whenever a track is stored: for caches built from the tracks. */
export const activityTracksVersion = (): string => {
  const row = db.prepare(`SELECT COUNT(*) AS n, MAX(fetchedAt) AS last FROM activity_track`).get() as { n: number; last: string | null };
  return `${row.n}:${row.last ?? ''}`;
};

/** Every stored track with when its ride started (ISO, as Garmin gave it); rides without GPS left out. */
export const getDatedActivityTracks = (): Array<{ startTime: string; track: Array<[number, number]> }> =>
  (db.prepare(`SELECT a.startTime, t.geometry FROM activity_track t JOIN activities a ON a.activityId = t.activityId
               WHERE t.geometry != '[]' AND a.startTime IS NOT NULL`).all() as Array<{ startTime: string; geometry: string }>)
    .map(r => ({ startTime: r.startTime, track: parseJson<Array<[number, number]>>(r.geometry, []) }))
    .filter(r => Array.isArray(r.track) && r.track.length > 1);

/** One ride's stored track, or null when there is none (not fetched, or no GPS). */
export const getActivityTrack = (activityId: string): Array<[number, number]> | null => {
  const row = db.prepare(`SELECT geometry FROM activity_track WHERE activityId = ? AND geometry != '[]'`).get(activityId) as { geometry: string } | undefined;
  const track = row ? parseJson<Array<[number, number]>>(row.geometry, []) : [];
  return track.length > 1 ? track : null;
};

export const saveActivityTrack = (activityId: string, geometry: Array<[number, number]>): void => {
  db.prepare('INSERT OR REPLACE INTO activity_track (activityId, geometry, fetchedAt) VALUES (?, ?, ?)')
    .run(activityId, JSON.stringify(geometry), new Date().toISOString());
};

/** Suggestions in the order they were stored (best first), saved routes newest first. */
export const getPlannedRoutes = (status: RouteStatus): PlannedRoute[] => {
  const order = status === 'saved' ? 'savedAt DESC, id DESC' : 'id ASC';
  const rows = db.prepare(`SELECT * FROM planned_route WHERE status = ? ORDER BY ${order}`).all(status) as any[];
  return rows.map(rowToRoute).filter((r): r is PlannedRoute => r !== null);
};

export const getPlannedRoute = (id: number): PlannedRoute | null =>
  rowToRoute(db.prepare('SELECT * FROM planned_route WHERE id = ?').get(id));

const ROUTE_COLUMNS = [
  'name', 'description', 'type', 'targetKm', 'distanceKm', 'elevationUp', 'elevationDown', 'durationMin',
  'durationSource', 'startLat', 'startLng', 'startLabel', 'geometry', 'highlights', 'surfaces', 'highlightCount',
  'highlightsPer10Km', 'generatedAt', 'source', 'router', 'garminShare', 'newShare', 'waypoints', 'surfaceLine', 'surfaceChecked', 'forSession', 'forDate', 'aiFallback', 'issues'
];

/** A new route as the row's named parameters. */
const routeParams = (r: NewPlannedRoute, generatedAt: string) => ({
  name: r.name, description: r.description, type: r.type, targetKm: r.targetKm,
  distanceKm: r.distanceKm, elevationUp: r.elevationUp, elevationDown: r.elevationDown,
  durationMin: r.durationMin, durationSource: r.durationSource,
  startLat: r.start.lat, startLng: r.start.lng, startLabel: r.start.label,
  geometry: JSON.stringify(r.geometry), highlights: JSON.stringify(r.highlights),
  surfaces: r.surfaces ? JSON.stringify(r.surfaces) : null,
  highlightCount: r.highlightCount, highlightsPer10Km: r.highlightsPer10Km, generatedAt,
  source: r.source, router: r.router, garminShare: r.garminShare, newShare: r.newShare,
  waypoints: JSON.stringify(r.waypoints ?? []),
  surfaceLine: r.surfaceLine ?? null,
  surfaceChecked: surfaceLevel(r.surfaceLine, r.surfaceChecked, r.trailsChecked),
  forSession: r.forSession ?? null,
  forDate: r.forDate ?? null,
  aiFallback: r.aiFallback ? JSON.stringify(r.aiFallback) : null,
  issues: r.issues?.length ? JSON.stringify([...new Set(r.issues)]) : null
});

const insertSuggested = () => db.prepare(`
  INSERT INTO planned_route (status, ${ROUTE_COLUMNS.join(', ')})
  VALUES ('suggested', ${ROUTE_COLUMNS.map(c => `@${c}`).join(', ')})
`);

/**
 * Store a new batch of suggestions. The previous batch goes in the same transaction, so the
 * list never holds two batches at once; saved routes are never touched.
 */
/**
 * The new batch in place of the old suggestions. `keepIds` survive: a suggestion being sent to
 * Garmin right now would otherwise be deleted under its upload, leaving the course without a route.
 */
export const replaceSuggestedRoutes = (routes: NewPlannedRoute[], keepIds: number[] = []): void => {
  const insert = insertSuggested();
  const generatedAt = new Date().toISOString();
  db.transaction(() => {
    db.prepare(`DELETE FROM planned_route WHERE status = 'suggested' AND id NOT IN (SELECT value FROM json_each(?))`)
      .run(JSON.stringify(keepIds));
    for (const r of routes) insert.run(routeParams(r, generatedAt));
  })();
};

/** One more suggestion next to the current batch (a saved route reworked). Returns its id. */
export const addSuggestedRoute = (route: NewPlannedRoute): number =>
  Number(insertSuggested().run(routeParams(route, new Date().toISOString())).lastInsertRowid);

/**
 * An imported route, stored straight as saved. `garminCourseId` links it to the Garmin course it
 * came from, so it is not sent back as a second copy.
 */
export const addImportedRoute = (route: NewPlannedRoute, garminCourseId: string | null): number => {
  const now = new Date().toISOString();
  const id = Number(db.prepare(`
    INSERT INTO planned_route (status, savedAt, garminCourseId, garminSyncedAt, ${ROUTE_COLUMNS.join(', ')})
    VALUES ('saved', @savedAt, @garminCourseId, @garminSyncedAt, ${ROUTE_COLUMNS.map(c => `@${c}`).join(', ')})
  `).run({ ...routeParams(route, now), savedAt: now, garminCourseId, garminSyncedAt: garminCourseId ? now : null }).lastInsertRowid);
  return id;
};

/** Saved routes linked to these Garmin courses. */
export const getImportedCourseIds = (): Set<string> =>
  new Set((db.prepare(`SELECT garminCourseId FROM planned_route WHERE status = 'saved' AND garminCourseId IS NOT NULL`).all() as Array<{ garminCourseId: string }>)
    .map(r => String(r.garminCourseId)));

/** A suggestion replaced in place by its reworked version: same id, same place in the list. */
export const rewriteSuggestedRoute = (id: number, route: NewPlannedRoute): boolean =>
  db.prepare(`UPDATE planned_route SET ${ROUTE_COLUMNS.map(c => `${c} = @${c}`).join(', ')} WHERE id = @id AND status = 'suggested'`)
    .run({ ...routeParams(route, new Date().toISOString()), id }).changes > 0;

/** What changes when the athlete reshapes a route by hand: the line and everything measured on it. */
export interface RouteLineUpdate {
  geometry: Array<[number, number, number]>;
  distanceKm: number;
  elevationUp: number;
  elevationDown: number;
  surfaces: Record<string, number> | null;
  highlights: RouteHighlight[];
  highlightCount: number;
  highlightsPer10Km: number;
  garminCourseId: string | null;
  garminSyncedAt: string | null;
  /** Share of the line never ridden before, measured again on the new line; null when unknown. */
  newShare: number | null;
  /** The via points the line is routed through, in riding order. */
  waypoints: Array<[number, number]>;
  /** The surface per point of `geometry`, or null when not known. */
  surfaceLine: string | null;
  /** Whether that surface is Komoot's for the whole line (see PlannedRoute.surfaceChecked); absent is false. */
  surfaceChecked?: boolean;
  /** Whether Komoot's MTB trails were laid over it (see PlannedRoute.trailsChecked); absent is false. */
  trailsChecked?: boolean;
  /** Who drew the line, when the whole line was drawn again (a reverse); absent keeps what is stored. */
  router?: PlannedRoute['router'];
  garminShare?: number;
  /** A new start (a one-way route reversed); absent keeps the stored one. */
  start?: { lat: number; lng: number; label: string | null };
}

/**
 * A route's line replaced in place, saved or not (a hand edit, or undoing one). The Garmin course
 * fields are written as given: an edited line is no longer the course in Garmin.
 */
export const updateRouteLine = (id: number, u: RouteLineUpdate): boolean =>
  db.prepare(`UPDATE planned_route SET geometry = @geometry, distanceKm = @distanceKm, elevationUp = @elevationUp,
      elevationDown = @elevationDown, surfaces = @surfaces, highlights = @highlights, highlightCount = @highlightCount,
      highlightsPer10Km = @highlightsPer10Km, garminCourseId = @garminCourseId, garminSyncedAt = @garminSyncedAt,
      newShare = @newShare, waypoints = @waypoints, surfaceLine = @surfaceLine, surfaceChecked = @surfaceChecked,
      router = COALESCE(@router, router), garminShare = COALESCE(@garminShare, garminShare),
      startLat = COALESCE(@startLat, startLat), startLng = COALESCE(@startLng, startLng),
      startLabel = CASE WHEN @startLat IS NULL THEN startLabel ELSE @startLabel END WHERE id = @id`)
    .run({
      id, geometry: JSON.stringify(u.geometry), distanceKm: u.distanceKm, elevationUp: u.elevationUp,
      elevationDown: u.elevationDown, surfaces: u.surfaces ? JSON.stringify(u.surfaces) : null,
      highlights: JSON.stringify(u.highlights), highlightCount: u.highlightCount, highlightsPer10Km: u.highlightsPer10Km,
      garminCourseId: u.garminCourseId, garminSyncedAt: u.garminSyncedAt, newShare: u.newShare,
      waypoints: JSON.stringify(u.waypoints),
      surfaceLine: u.surfaceLine ?? null,
      surfaceChecked: surfaceLevel(u.surfaceLine, u.surfaceChecked, u.trailsChecked),
      router: u.router ?? null, garminShare: u.garminShare ?? null,
      startLat: u.start?.lat ?? null, startLng: u.start?.lng ?? null, startLabel: u.start?.label ?? null
    }).changes > 0;

/**
 * The `surfaceChecked` column: 0 not checked, 1 Komoot's surface for the whole line, 2 that plus
 * Komoot's MTB trails laid over it. Nothing without a surface line.
 */
export const surfaceLevel = (line: string | null | undefined, checked?: boolean, trails?: boolean): number =>
  !line || !checked ? 0 : trails ? 2 : 1;

/**
 * The surface per point filled in afterwards for a route stored without one. Only written while
 * the line is still the one it was measured on (same number of points), so an edit in between wins.
 */
export const setRouteSurfaceLine = (id: number, surfaceLine: string, surfaces: Record<string, number>, level: number): boolean =>
  db.prepare(`UPDATE planned_route SET surfaceLine = ?, surfaces = ?, surfaceChecked = ? WHERE id = ? AND json_array_length(geometry) = ?`)
    .run(surfaceLine, JSON.stringify(surfaces), level, id, surfaceLine.length).changes > 0;

/**
 * A route whose surface was checked as far as it can be (Komoot takes other roads for much of
 * it): marked, so it is not asked again until the line changes.
 */
export const markRouteSurfaceChecked = (id: number, level: number): boolean =>
  db.prepare('UPDATE planned_route SET surfaceChecked = ? WHERE id = ?').run(level, id).changes > 0;

export interface HighlightDates { createdAt: string | null; lastActivityAt: string | null }

/** Stored dates for these highlights, fetched after `since`. */
export const getHighlightDates = (ids: number[], since: string): Map<number, HighlightDates> => {
  const out = new Map<number, HighlightDates>();
  if (ids.length === 0) return out;
  const rows = db.prepare(`SELECT id, createdAt, lastActivityAt FROM highlight_dates WHERE fetchedAt > ? AND id IN (${ids.map(() => '?').join(',')})`)
    .all(since, ...ids) as Array<{ id: number; createdAt: string | null; lastActivityAt: string | null }>;
  for (const r of rows) out.set(r.id, { createdAt: r.createdAt, lastActivityAt: r.lastActivityAt });
  return out;
};

export const saveHighlightDates = (id: number, d: HighlightDates): void => {
  db.prepare('INSERT OR REPLACE INTO highlight_dates (id, createdAt, lastActivityAt, fetchedAt) VALUES (?, ?, ?, ?)')
    .run(id, d.createdAt, d.lastActivityAt, new Date().toISOString());
};

/** A new name, given by the athlete. */
export const renamePlannedRoute = (id: number, name: string): boolean =>
  db.prepare('UPDATE planned_route SET name = ? WHERE id = ?').run(name, id).changes > 0;

/** Keep a suggestion. Returns false when the id does not exist. */
export const savePlannedRoute = (id: number): boolean =>
  db.prepare(`UPDATE planned_route SET status = 'saved', savedAt = COALESCE(savedAt, ?) WHERE id = ?`)
    .run(new Date().toISOString(), id).changes > 0;

/** The line a route had when its unconfirmed hand edit began (JSON), or null. */
export const getRouteEditBase = (id: number): string | null =>
  (db.prepare('SELECT editBase FROM planned_route WHERE id = ?').get(id) as { editBase: string | null } | undefined)?.editBase ?? null;

export const setRouteEditBase = (id: number, base: string | null): void => {
  db.prepare('UPDATE planned_route SET editBase = ? WHERE id = ?').run(base, id);
};

/** Saved routes with a hand edit not yet confirmed or cancelled. */
export const routesBeingEdited = (): number[] =>
  (db.prepare("SELECT id FROM planned_route WHERE editBase IS NOT NULL AND status = 'saved'").all() as Array<{ id: number }>).map(r => r.id);

export const deletePlannedRoute = (id: number): boolean => {
  db.prepare('DELETE FROM route_ride WHERE routeId = ?').run(id);
  return db.prepare('DELETE FROM planned_route WHERE id = ?').run(id).changes > 0;
};

export interface RouteRideLink { routeId: number; activityId: string; rideDate: string; overlap: number }

/** A ride recognised as having followed a saved route. Stored once; a second check changes nothing. */
export const saveRouteRide = (l: RouteRideLink): void => {
  db.prepare('INSERT OR IGNORE INTO route_ride (routeId, activityId, rideDate, overlap) VALUES (?, ?, ?, ?)')
    .run(l.routeId, l.activityId, l.rideDate, l.overlap);
};

/**
 * For the coach's ride list: the saved route each recognised ride followed, with its unpaved share.
 * Here, not in route.service.ts: the coach (gemini.service.ts) reads it, and route.service.ts
 * imports the coach, so living there made the two import each other.
 */
export const routesOfRides = (): Map<string, { name: string; unpaved: number | null }> => {
  const rows = db.prepare(`SELECT r.activityId, p.name, p.surfaces FROM route_ride r
                           JOIN planned_route p ON p.id = r.routeId AND p.status = 'saved'
                           ORDER BY r.rideDate DESC`).all() as Array<{ activityId: string; name: string; surfaces: string | null }>;
  const out = new Map<string, { name: string; unpaved: number | null }>();
  for (const r of rows) {
    if (out.has(r.activityId)) continue;
    const s = parseJson<Record<string, number> | null>(r.surfaces, null);
    out.set(r.activityId, { name: r.name, unpaved: s ? Math.round(((s.gravel ?? 0) + (s.trail ?? 0)) * 100) : null });
  }
  return out;
};

/** Every recognised ride of a saved route, newest first. */
export const getRouteRides = (): RouteRideLink[] =>
  db.prepare(`SELECT r.routeId, r.activityId, r.rideDate, r.overlap FROM route_ride r
              JOIN planned_route p ON p.id = r.routeId AND p.status = 'saved'
              ORDER BY r.rideDate DESC`).all() as RouteRideLink[];

export const markPlannedRouteSynced = (id: number, courseId: string): void => {
  db.prepare('UPDATE planned_route SET garminCourseId = ?, garminSyncedAt = ? WHERE id = ?')
    .run(courseId, new Date().toISOString(), id);
};
