# Velomate: Project Reference

> Cycling training dashboard with Garmin Connect integration and AI-driven adaptive training plans.
> Backend: Express/TypeScript + better-sqlite3 · Frontend: Vue 3 + Pinia + Vue Router + Vite · Desktop shell: Electron (auto-updates via GitHub Releases) · DB: SQLite

---

## Running the project

```bash
# From repo root
npm run install-all       # install frontend + backend deps
npm run dev                # backend (ts-node + nodemon, :2012) + frontend (vite, :5173) concurrently
npm run build               # build frontend (vue-tsc + vite) then backend (tsc → dist/)
npm start                   # run built backend only (serves frontend/dist as static files)

npm run electron:dev        # build backend, then launch frontend dev server + Electron shell together
npm run electron:build      # build everything, package installers (dist-electron/), no publish
npm run electron:publish    # same, but uploads installers as a GitHub Release (needs GH_TOKEN, repo scope)
npm run electron:rebuild    # rebuild better-sqlite3's native binding against Electron's Node ABI
npm run test:unit           # unit tests (node:test via tsx, backend/src/test/unit/): no network, no AI
npm run test:plans          # AI plan test harness, six synthetic athletes (spends Gemini quota)
```

In dev, the frontend on :5173 proxies API calls to :2012. In a build (Docker, Node-only, packaged Electron), Express serves `frontend/dist` directly. Backend port: `process.env.PORT || 2012`.

---

## Directory layout

```
velomate/
├── electron-main.js              ← Electron main process entry
├── electron/preload.js           ← contextBridge: window controls + update IPC → window.electronAPI
├── electron-builder.yml          ← packaging + GitHub Releases publish/update-feed config
├── backend/
│   ├── src/
│   │   ├── server.ts                  ← Express app + all API routes + runGeminiAutoCheck()
│   │   ├── route-planner.router.ts    ← the route planner's router (/api/routes*), mounted by server.ts
│   │   ├── types.ts / logger.ts / utils.ts (localDate(), APP_NAME)
│   │   ├── prompts/                   ← ALL prompt text as .md files (shared/, plan/, free/, routes/) + loader.ts
│   │   └── services/
│   │       ├── database.service.ts    ← SQLite CRUD (sync) + PlanEntry/WorkoutStep types
│   │       ├── gemini.service.ts      ← Gemini API, prompt building, auto-skip detection, parseZones()
│   │       ├── review.service.ts      ← Trend card "Coach's view": its prompt data block + storing the answer
│   │       ├── ride-metrics.ts        ← parseZones, hrGapMinutes, fitness/fatigue/form (mirrors trainingLoad.ts)
│   │       ├── goal-event.ts          ← goal event: sanitize, phase from the calendar, prompt block (mirrors utils/goalEvent.ts)
│   │       ├── plan-rules.ts          ← FREQUENCY / SPACING checked in code after the model answered
│   │       ├── activity.service.ts    ← Garmin activity fetch + mapping
│   │       ├── garmin.service.ts / sso.service.ts ← OAuth2/session, SSO login + MFA
│   │       ├── profile.service.ts     ← HR profile calc + config.json fallback
│   │       ├── power.service.ts       ← FTP, best 20-min power, IF, Garmin FTP lookup
│   │       ├── workout.service.ts     ← Garmin workout upload + schedule, sanitizeStructure()
│   │       ├── route.service.ts       ← route planner core (candidates, fitting, cross-reference, naming, GPX)
│   │       ├── komoot.service.ts      ← Komoot Highlights, Komoot routing with surface, Photon place search
│   │       ├── garmin-routes.service.ts ← Garmin popularity routing, unpaved sections, round trips, courses
│   │       └── ridden.service.ts      ← adventure mode: past ride tracks and the "ridden before" grid
│   ├── src/test/unit/                 ← unit tests (own tsconfig.test.json: "@/" points at frontend/src for mirror tests)
│   ├── scripts/copy-prompts.js        ← build step: src/prompts/**/*.md → dist/prompts
│   └── config.json                    ← HR profile fallback (legacy, still read/written)
└── frontend/src/
    ├── App.vue, main.ts, types.ts, router/, stores/, views/, components/, composables/
    ├── utils/trainingLoad.ts          ← ride load (zone TRIMP), fitness/fatigue/form
    ├── utils/electron.ts              ← isElectron(), electronAPI()
    └── views/RoutePlannerView.vue, components/routes/, stores/routes.store.ts, assets/routes.css
                                        ← the route planner, lazy-loaded
```

SQLite DB: `VELOMATE_DB_PATH` if set (Docker sets `backend/data/velomate.db`), else `%APPDATA%\velomate\velomate.db` on Windows and `~/velomate/velomate.db` elsewhere (no dot; dev, packaged Electron and the Pi alike, so do not "fix" it: existing data lives there).

---

## Database schema (better-sqlite3, synchronous, WAL mode)

Zone data is stored as **flat min/max or seconds columns**, not JSON blobs.

```sql
activities    -- Garmin cycling activities (upsert by activityId)
  activityId TEXT PK, name, type, startTime, distanceKm REAL, durationMinutes INTEGER,
  averageHr, maxHr, averagePower, maxPower INTEGER,
  normPower, max20MinPower INTEGER,                    -- power-meter rides only, NULL otherwise
  z1Sec .. z5Sec INTEGER,                              -- seconds per zone, nullable
  perceivedExertion INTEGER, feelingAfterExercise INTEGER,  -- 0-100 Garmin scale, filled in separately
  feedbackCheckedAt TEXT,                              -- last time Garmin was asked for RPE/feeling
  fetchedAt TEXT

analysis      -- id=1 singleton: stats over last 90 days
  totalCyclingRides, maxRecordedHr, estimatedMaxHr, estimatedLthr, averageRideDurationMinutes,
  z1min/z1max .. z5min/z5max, updatedAt

profile       -- id=1 singleton: maxHr, lthr, z1min/z1max .. z5min/z5max, hasCustomOverrides, lastUpdated

settings      -- key/value store (see "Settings stored in DB")

daily_checkin -- date TEXT PK (YYYY-MM-DD local), feeling INTEGER (1-5), note, createdAt, updatedAt

free_suggestion -- free training mode: one dateless "next workout" per row
  id PK, workoutType, reason, priority, coachNote, structure (JSON|null), loadAssessment (JSON),
  status ('open'|'synced'|'completed'|'dismissed'|'superseded'|'expired'),
  generatedAt, syncedAt, syncedForDate, completedDate, completedActivityId, executionScore, executionNote

planned_route -- route planner: one generated or saved route per row (editBase: the line before an unconfirmed hand edit)
  id PK, name, description, type ('road'|'gravel'|'mtb'), status ('suggested'|'saved'),
  source ('ai'|'garmin'|'highlights'|'import'), router ('garmin'|'komoot'|'mixed'), garminShare REAL,
  newShare REAL (NULL when no ridden tracks are known), targetKm, distanceKm, elevationUp, elevationDown,
  durationMin, durationSource, startLat, startLng, startLabel,
  geometry (JSON [[lat,lng,alt],...], thinned to 4 m), highlights (JSON), surfaces (JSON|null),
  highlightCount, highlightsPer10Km, generatedAt, savedAt, garminCourseId, garminSyncedAt,
  waypoints (JSON [[lat,lng],...]: the via points / edit handles),
  surfaceLine TEXT (one letter per geometry point: p paved, c cobbles, g gravel, t unpaved, s singletrack, u unknown;
               ignored unless its length matches the geometry),
  surfaceChecked INTEGER (1 = surfaceLine is Komoot's for the whole line, way types included;
                 2 = that plus Komoot's MTB trails laid over it: `trailsChecked`),
  issues TEXT (JSON RouteIssue[]: komoot-down | garmin-altitude | no-elevation | no-highlights | type-guessed; NULL = none)

highlight_dates -- Komoot highlight id PK, createdAt, lastActivityAt (newest tip/photo seen), fetchedAt (refetched after 30 days)

plan_score    -- date PK, activityId, score: coach scores of plan days, kept after they leave the stored plan
                 (written in coachViewContext(); the Coach's view "before" period needs them)

activity_track -- activityId PK, geometry (JSON [[lat,lng],...] thinned to 40 m; '[]' = no GPS), fetchedAt

recommendation -- id=1 singleton: current AI training plan
  workoutType, reason, priority, weeklyPlan (JSON PlanEntry[]), nextWeekOverview (legacy),
  nextWeekFocus, changeNote, changedEntries (JSON PlanChange[]), loadAssessment (JSON), generatedAt,
  aiFallback (JSON), garminStale (JSON { lastSync } when made while the last Garmin sync had failed; also on free_suggestion)
```

- **`nextWeekOverview` is legacy**: `upsertRecommendation()` always writes NULL. Don't resurrect it; `nextWeekFocus` (1-2 sentences on the theme of `weeklyPlan[7..13]`) replaced it.
- Column additions to tables with data worth keeping use idempotent `ALTER TABLE ... ADD COLUMN` behind `hasColumn()`.
- **Rides deleted in Garmin are deleted here** (`findDeletedActivities()` after every successful sync, `deleteActivities()` with track and route links): only when missing from the list *within the period it covers* (`coveredFrom`) AND Garmin answers 404 for the ride itself. More than 10 missing at once is not believed; at most 5 checked per sync; a missing ride Garmin still has as a ride is not asked again until a restart; one Garmin now has as another sport (retyped) is removed too. Exists because a deleted duplicate counted twice in load for weeks. Plan days it completed keep their status.
- `perceivedExertion`/`feelingAfterExercise` are **excluded from the bulk-upsert `ON CONFLICT` clause**, so a sync never clobbers them. Only two writers: `fetchAndStoreRecentFeedback()` and `POST /api/activities/:id/feedback`. The fetch asks (5 per sync) for rides missing either value: each once, and again every 6 h while under 7 days old (`feedbackCheckedAt`); it used to re-ask the same five unrated rides forever.

---

## Key types

```typescript
// backend/src/services/database.service.ts
interface PlanEntry {
  date: string;           // YYYY-MM-DD
  type: string;           // Sprint | VO2Max | Threshold | Tempo | LongRide | Rest
  reason: string;
  status: 'planned' | 'completed' | 'skipped' | 'auto-skipped';
  structure?: WorkoutStructure | null;
  executionScore?: number | null;   // 0-100, AI-generated
  executionNote?: string | null;
}

interface WorkoutStep {
  stepType: 'WarmUp' | 'Run' | 'Recovery' | 'Cooldown';
  durationSec: number;
  zone: 'z1' | 'z2' | 'z3' | 'z4' | 'z5';
  label: string;
}
```

(`frontend/src/types.ts` additionally declares `'completed-partial' | 'completed-mismatch'`; unused drift.)

---

## Execution scoring (AI-driven, not rule-based)

There is **no `classifyExecution()`**. Two steps:

1. **Binary match** (`classifyCompletedEntries()`): a planned **non-Rest** entry with a ride on that date → `'completed'`. Tie-break via `bestRidePerDate()`: a ride named "Velomate" wins, else the longest. Rest is excluded deliberately (riding on a rest day does not complete it; a past Rest day stays `'planned'`). An `auto-skipped` day is completed when a ride turns up later (the skip was an inference); an explicit `skipped` is left alone.
2. **Quality scoring**: `executionScore`/`executionNote` come from the *same* Gemini call that regenerates the plan, using the rubric in the prompt (90-100 / 75-89 / 60-74 / 40-59 / 0-39).

`parseZones()` returns null for malformed or all-zero zone arrays.

---

## AI / Gemini integration

### Key invariant
The **first plan** (and first free suggestion) is ONLY generated when the user clicks **"Generate my first plan"**, or by `/api/training/resume`. Auto-checks never create it.

### Auto-check (`runGeminiAutoCheck()` in `server.ts`)
Runs at startup, then hourly:
1. No API key, or training paused → skip
2. Sync activities; detect auto-skips (`detectAutoSkippedEntries()`, excluding pause windows: `paused_since` and `pause_windows`) → regenerate. Also regenerate for newly-completed rides when `instant_score_on_new_activity` is on (default)
3. No plan yet → stop
4. Auto-pause after `inactivityPauseDays` (default 14) without a completed workout
5. Otherwise regenerate only if plan is >23h stale
6. On Gemini 429 → stamp `gemini_last_generated` to back off for 23h

**Steps 2 and 4 only run after a Garmin sync that succeeded** (`syncActivitiesFromGarmin()` returns `true`): they infer from the *absence* of rides, and with Garmin unreachable absence means "could not look" (this once auto-skipped a week and paused training for 38 days).

### `generateRecommendation(previousPlan?, pauseContext?, pinnedTodayType?)`
- Retries with a shrinking activity window (`ACTIVITY_WINDOWS = [21, 14, 10]` days) on `finishReason === 'MAX_TOKENS'`.
- Goes through `callGeminiWithFallback()` → `callGemini()`: up to 4 attempts on 429 (honours Retry-After) and 500/503/504 (3s, 6s, 12s); other statuses throw. 7-minute axios timeout per attempt (`GEMINI_TIMEOUT_MS`), so a hung request can never block the single-flight promise forever.
- `responseMimeType: "application/json"`; always join all parts: `parts.map(p => p.text ?? '').join('')`.
- `temperature: 0.2` (low on purpose: plan stability). `thinkingConfigFor(model)`: `{ thinkingLevel: 'low' }` for non-lite Gemini 3+ (incl. Gemini 4 Hydrogen, which refuses `minimal`), nothing otherwise (2.x/Gemma reject it). `logUsage()` logs duration and tokens; check it before changing the level.
- **Single-flight**: `planGenerationInFlight` / `freeGenerationInFlight`; a concurrent caller joins the running generation. Callers that just changed something (check-in, rating, skip, move, resume, dismiss, explicit free refresh) pass `{ afterChange: true }` and get **one** follow-up run afterwards (`planFollowUp` / `freeFollowUp`), since the running prompt predates their change. `isGenerationInFlight()` counts a queued follow-up.
- Only `weeklyPlan[0..6]` get a `structure` (`STRUCTURED_WINDOW_DAYS`); days 7-13 are typed outlines. Only week one is synced and the plan regenerates daily. Don't restore structures for week two (it doubled output tokens and caused truncation).
- Validation: exactly 14 entries (`PLAN_WINDOW_DAYS`), every type valid (`normalizeWorkoutType()` fixes spelling, anything else fails and keeps the previous plan). `weeklyPlan[0]` is authoritative over `today.type`. Dates are set from the calendar, never trusted from the model. A pinned today is enforced in code (structure dropped). The goal event's day is enforced as a Rest entry naming the event (not over a pin). Bad priority → medium.
- **FREQUENCY and SPACING are checked in code** (`planRuleViolations()`, `plan-rules.ts`) on the merged plan, before anything is stored: a first answer that breaks them is asked for **once** more, with `plan/rule-correction.md` (the broken rules + the previous types) appended after the pinned reminder; that second answer is stored whatever it says (logged), and when it fails or comes back cut off the first answer is stored after all (`accept()`: the answer handling in `_attemptGeneration` is a re-runnable `apply()` that reads the live plan again), so a 429 on the second chance never costs the update. Only days the model chose count (`locked`: done, skipped, moved mid-call, pinned, event day), and a skipped day is no ride (no SPACING against it, not "below" for it). FREQUENCY uses the same `rideFrequency()` as TRAINING LOAD; "below RIDES PER WEEK" is only called wrong when nothing could make the athlete NOT READY (`readinessInDoubt()`: pause context, check-in ≤ 2 or hard rating in 3 days, a score < 60) and the model's own fatigue is `low`. Exists because the high-volume test athletes got quality days back to back (12 Dec 2026).
- Merges statuses/scores/types from the plan **as stored at write time** (re-read in `_attemptGeneration`), not from `previousPlan`, so a skip/move/completion during the call is not clobbered. A non-`planned` day keeps its stored type, and so does a day moved during the call (no model structure for it). Never re-scores a scored entry (the prompt tells the model to leave SCORED entries out of `executionScores[]`; repeating them only cost output tokens), and only takes a score on a `completed` day (a model score on a planned day used to block the real one). Plan dates are the prompt's TODAY + i (`promptDay`), not the clock at parse time (an answer past midnight shifted the plan). Keeps a rolling 14 days of ALL past entries (any status; do NOT filter to `completed`, that drops every past Rest day).
- Every structure goes through `sanitizeStructure()` (`workout.service.ts`), which fixes null/zero durations, drops <20s work steps, enforces minimum warm-up/cool-down/recovery lengths, merges a trailing Recovery into the Cooldown, merges adjacent easy steps, adds missing warm-up/cool-down, recomputes `totalMinutes`, returns null when no work is left. Sync runs it too.
- Always returns `getStoredRecommendation()`.

### `changeNote` + `changedEntries`
- **`changedEntries` is computed** by `diffPlans()`, never asked of the model. It excludes days before today, days that were not `'planned'`, and days whose type is unchanged.
- **`changeNote` is the model's reason**, placed **after `weeklyPlan`** in the output order. The prompt says the athlete sees the computed list next to it.
- The EXISTING SCHEDULED WORKOUTS block includes today (because `diffPlans` does); a pinned today gets its own MANDATORY line.
- `PlanChanges.vue` is a dialog from a header button in `AiPlanCard.vue`, only shown when there are changes or a note.

### Prompt structure: static `systemInstruction` + dynamic athlete turn
- `PLAN_SYSTEM_INSTRUCTION` / `FREE_SYSTEM_INSTRUCTION`: byte-identical on every call (role, `ACTIVITY_DATA_NOTES`, `WORKOUT_TYPE_GUIDELINES`, `CALIBRATION_GUIDELINES`, `SCORING_RUBRIC`, schema, STRICT RULES). Better adherence and a cacheable prefix.
- `buildPrompt()` / `buildFreePrompt()`: only this athlete, today.
- **Goal event** (`goal_event` setting, `goal-event.ts`): the phase is computed from the calendar (base > 84 days, build 22-84, peak 11-21, taper 1-10, event, recovery up to 7 days after; then ignored) and goes in the athlete turn as `{{GOAL_EVENT}}` (plan mode adds the event's `weeklyPlan` index inside the window). What the phases mean is static: `shared/goal-phases.md` as `{{GOAL_PHASES}}` in both system instructions. It defers to READINESS and the STRICT RULES; TAPER is the one exception to the LONG RIDE figure and SESSION LENGTH (both name it). The frontend's `utils/goalEvent.ts` mirrors the bands (unit-tested); the card shows `GoalEventLine.vue` and the week cell an Event flag. Setting it re-plans (`triggerAdaptiveRegen`). In the training profile it comes **before** "Other Goals & Constraints" (`user_goals`), whose hint sends dated events to it; `*/athlete-goals.md` say the GOAL EVENT block's date and PHASE win over anything in the free text (a typed "currently in build phase" contradicted a computed taper).
- Text lives in `backend/src/prompts/` (`plan/system.md`, `free/system.md`, `*/athlete.md`, shared blocks in `shared/` pulled in as `{{NAME}}`). Data rows are formatted in code; anything that *instructs* the model is a file.
- **Never move a static block into the per-call turn to interpolate a value.** Cross-references in the static half name the block ("in the PREVIOUS PLAN COMPLIANCE block"), never "above".
- **Output key order is load-bearing**: `executionScores` → `loadAssessment` → `today` → `weeklyPlan` → `nextWeekFocus` (evidence → judgement → plan).

`buildPrompt()` assembles date, preferences, pause context, `buildPreviousAssessmentBlock()`, compliance, pinned-today block, existing scheduled workouts, HR profile/zones, 90-day analysis, `buildTrainingLoadBlock()`, and the ride table. Two blocks exist because the model got these wrong itself:
- **`buildTrainingLoadBlock()`**: weekly volume over four 7-day blocks, Z3+ minutes, days since last hard effort, consecutive training days, last rideless day. The rideless scan starts at **yesterday**, and the weekly average covers only blocks the history actually reaches.
- **`buildPreviousAssessmentBlock()`**: needed for PLAN STABILITY condition (d).

Rides are one line each via `formatActivityLines()`; the column order is documented in `ACTIVITY_DATA_NOTES`, change both together.

### AI model selection
- The model is **free text**. `SettingsPanel.vue` shows three cards (`MODEL_CHOICES`): **Accurate** (`gemini-4-hydrogen`, default), **Super fast** (`gemini-3.5-flash-lite`), **Custom** (ID field inside its card). A stored non-preset reopens as Custom with that value.
- Helpers in `gemini.service.ts`: `normalizeModelId()` (trim, strip `models/`, lowercase), `isValidModelId()` (format check `/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/`, not an allowlist), `getGeminiModel()` (the only read path). Never read `getSetting('gemini_model')` directly.
- `POST /api/settings/gemini-model` validates server-side too: the model lands in the request URL path.
- **Fallback** (`gemini_model_fallback`, opt-out): `getModelChain()` is custom → Accurate → Super fast and **never goes back up**. A model with a successor gets `FALLBACK_AFTER_MS` (90s) including retries; the last model keeps the full 7 minutes. A failed model is dropped from the chain for the rest of that generation. Switch off = old behaviour exactly. Logged as `… failed (…) — falling back to <model>`.
- **Fallback shown per result**: `aiFallbackOf(model, failed)` gives `{ used, wanted, failed }` when the answering model is not `getGeminiModel()`, else null. `failed` lists every attempt that gave nothing usable, as `{ model, reason }` (`aiFailReason()`: quota, busy, timeout, refused, unreachable; `generateJson()` adds cut-off, empty, unreadable; the planner adds unusable). One list whether the fallback is on or off: the text just names what is in it ("Accurate was out of quota", "Accurate did not answer in time, then Super fast gave an answer that could not be read"). A plan generation keeps its chain's failures beside the chain array (`failuresOf(models)`), so a model dropped in an earlier window retry still counts; `generateJson()` reports them through `onModel(model, failed)` and on a thrown error as `err.aiFailures`. Stored as `aiFallback` (JSON column) on `recommendation`, `free_suggestion` and `planned_route`. The Coach's view gets no warning (the athlete's choice: the plan's warning covers it). A route records the select call's model (`onModel` of `generateJson()`), or `used: 'none'` when `fallbackPicks()` chose in code; a rework keeps the original's unless a custom wish was read by a fallback. Route naming is not recorded (`quickMs` goes to the fastest model by design). UI: one line, `components/ui/AiFallbackNote.vue` (on `WarnNote.vue`, the app's one "not as planned" note), on the plan / free card and inside the opened route card only (no mark on the closed card: one warning is enough), texts in `utils/aiModel.ts`.

### Settings stored in DB
| Key | Description |
|-----|-------------|
| `gemini_api_key` | Raw API key |
| `gemini_model` | Default `gemini-4-hydrogen`. Always stored normalized |
| `gemini_model_fallback` | `'0'` disables the model fallback |
| `gemini_last_model` | Model that actually answered the last plan generation (header shows it). Cleared when the athlete picks another model |
| `garmin_plan_workout_ids` / `garmin_free_workout_ids` | JSON lists of the Garmin workout ids each mode uploaded (last 500), so plan and free workouts with the same name are told apart |
| `gemini_last_generated` | ISO timestamp; `'0'` = force regen |
| `preferred_long_ride_days` | Comma-separated day names. Legacy `preferred_long_ride_day` read as fallback, never written |
| `inactivity_pause_days` | Default 14 |
| `user_goals` | Free text, max 500 chars |
| `goal_event` | JSON `{ name, date }` (name ≤ 80, quotes/line breaks removed: it lands in the prompt). `POST /api/settings/goal-event` |
| `garmin_sync_failed_at` | ISO time, set while the last Garmin activity sync failed (or no session), deleted by one that works. A generation then stores `garminStale`, read when its prompt is built (a sync ending mid-call must not decide it) |
| `training_paused`, `paused_since`, `pause_reason` | Pause state |
| `pause_windows` | JSON `[{ from, to }]`, last 5 finished pauses (`to` exclusive), read by auto-skip |
| `last_plan_activity_date` | Auto-pause inactivity detection |
| `setup_complete` | `'1'` when HR profile confirmed |
| `instant_score_on_new_activity` | `'0'` disables regen on newly-completed rides. **Automatic paths only**, never gates athlete input |
| `free_training_mode` | `'1'` = free mode |
| `trend_hidden` / `trend_collapsed` / `trend_view` | Trend card state, sanitized server-side (`sanitizeTrendHidden()`, `sanitizeTrendView()`). In `trend_view`, `to: null` means "up to today" |
| `ftp_watts` / `ftp_source` / `garmin_ftp` | FTP, `'garmin'` or `'manual'`, and Garmin's last value |
| `birth_date` / `birth_date_source` / `garmin_birth_date` | Age, same Garmin/manual pattern as FTP (`age.service.ts`). Prompt gets `ATHLETE: N years old` and the AGE bullet in `calibration.md` |
| `ui_theme` / `mintberry_unlocked` | Theme (validated server-side) and easter-egg discovery flag |
| `ride_review` | JSON: the last Coach's view (`RideReview`), written by every plan / free generation. Earlier formats (no `progress`) read as none |
| `route_prefs` | JSON `{ home, last, form }` for the route planner, re-validated on read (`getRoutePrefs()`). `form` also holds `count`, `adventure`, `matchTraining`, `spread`, `routing` (`garmin` | `both` | `komoot`, default `garmin`), `staleMonths` (1-60, default 18), `hideStale` and `folded` (the request form folded) (also sent with a generate request: the form is saved 800 ms after a change); `map` holds the map's layers (`base`, `heatmap`, `kmMarks`, `highlights`), saved on every change |

---

## API endpoints

```
GET    /api/status                          ← { loggedIn }
POST   /api/logout | /api/login | /api/mfa

GET    /api/dashboard                       ← { activities, analysis, profile } from DB
GET    /api/profile                         ← profile incl. power fields (ftp, ftpSource, garminFtp, best20Power, ...)
POST   /api/profile                         ← { maxHr, lthr, zones, ftp?, age? } → DB + config.json.
                                               ftp/age: value sets, null clears, absent leaves alone

GET    /api/activities                      ← same as dashboard
POST   /api/activities/refresh              ← Garmin sync + analysis + classify entries; instant regen on new
                                               completions (gated by instant_score_on_new_activity, never while
                                               paused; stamps gemini_last_generated like every regeneration);
                                               `garminFailed: true` when the rides could not be fetched
POST   /api/activities/:activityId/feedback ← { rpe?: 1-10, feeling?: 1-5 } → Garmin FIRST, then local;
                                               triggerAdaptiveRegen (not gated)

GET    /api/review                          ← { review }: the Coach's view the last plan generation wrote
GET    /api/checkin                         ← { today, history[] } (last 10 rows)
GET    /api/checkins?from=YYYY-MM-DD        ← every check-in since a date (Trend card)
POST   /api/checkin                         ← { feeling: 1-5, note? } → upsert today, re-plan if changed
DELETE /api/checkin                         ← clears today's answer, re-plans if there was one

POST   /api/sync-workouts                   ← upload this week's planned workouts + schedule; 409 { nothingToSync } when
                                               none is planned in today..today+6

GET    /api/settings/gemini-key             ← key status + all AI/app settings
POST   /api/settings/gemini-key | DELETE    ← set (forces regen) / remove key
POST   /api/settings/gemini-model           ← { model } → 400 on bad ID
POST   /api/settings/gemini-model-fallback  ← { enabled }
POST   /api/settings/trend-collapsed | trend-view | trend-hidden
POST   /api/settings/preferred-long-ride-days | inactivity-pause-days | instant-score-on-new-activity
POST   /api/settings/free-training-mode     ← { enabled } (also resets gemini_last_generated)
GET|POST /api/settings/training-goals
POST   /api/settings/goal-event             ← { goalEvent: { name, date } | null } → 400 on a bad or past date; re-plans on change
POST   /api/settings/setup-complete

POST   /api/training/pause | /api/training/resume

GET    /api/recommendation                  ← plan, or { notConfigured } / { paused } / { noData };
                                               stale (>23h), regenerating
POST   /api/recommendation/cancel           ← stop the running plan update (`cancelGeneration()`), nothing written
POST   /api/recommendation/refresh | skip-today | reschedule { fromDate, toDate }
                                               skip: 400 on Rest, 409 when the day is no longer planned;
                                               reschedule: 409 when either day is no longer planned (both
                                               checked after their own sync: a ride may just have completed it)

GET    /api/free-training                   ← free mode only (409 otherwise)
POST   /api/free-training/refresh | dismiss | sync
POST   /api/free-training/cancel            ← stop the running update; after a dismiss the dismissed suggestion comes back

GET    /api/debug/raw-activity | garmin-power-data | garmin-hr-data | garmin-routing   ← diagnostic only

GET    /api/routes                          ← { suggestions[], saved[], prefs, progress, limits, effort scale }
GET    /api/routes/progress                 ← { progress, partial, notice }: notice of the last finished generation
POST   /api/routes/generate                 ← { start, distanceKm (10-250), type, count (1-10), wishes?, adventure?, matchTraining? }
                                               409 while running, 422 when too few highlights
POST   /api/routes/cancel                   ← stop the running generation (`cancelGeneration()`): the AI call aborts at once,
                                               routing stops between routes, nothing stored; its generate answers 409. Stop shows for new routes only (a rework cannot be stopped); the date lookup of the 'age' step races its budget and the stop per batch, and a stopped run's Garmin loops add no notice
POST   /api/routes/form | /api/routes/home | /api/routes/map
GET    /api/routes/places?q=&lat=&lng= | place-name?lat=&lng=
POST   /api/routes/:id/save
POST   /api/routes/:id/rework               ← { adjust: unpaved|paved|highlights|shorter|longer|custom, adventure?, wish? }
                                               → { route, summary, unchanged, notice }
POST   /api/routes/:id/reshape              ← saved only: { from, to }, { moveIndex, to }, { removeIndex } or { insertAt }
POST   /api/routes/:id/reverse | undo-edit | redo-edit
POST   /api/routes/:id/edit-done | edit-cancel ← confirm the hand edit, or put the line back as it was before it
GET    /api/routes/:id/nearby               ← highlights within 2.5 km it does not pass (or ?lat&lng&radiusKm)
POST   /api/routes/:id/surface-line         ← fill a missing surface per point (Garmin paved/unpaved), no history
GET    /api/routes/:id/highlight-dates      ← { dates: { [highlightId]: { createdAt, lastActivityAt } } }
POST   /api/routes/:id/rename               ← saved only: { name } (≤ 80) → { route, wasInGarmin }
GET    /api/routes/import/garmin-courses    ← the athlete's Garmin courses, `imported` when already saved
POST   /api/routes/import/garmin            ← { courseId, type? } → saved route linked to that course; 409 if already saved
POST   /api/routes/import/gpx?type=&name=   ← raw GPX body (≤ 20 MB, own express.text parser) → saved route
DELETE /api/routes/:id
GET    /api/routes/:id/gpx
POST   /api/routes/:id/send-to-garmin       ← private course, marks saved; never sent twice

GET    *                                    ← SPA catch-all
```

---

## Theming and visual language

- **Tokens**: global (radius scale, font, transitions) vs. themeable (28: surface ladder, `--surface-inset`, hairlines, `--raise-*`, text, accent, zone ramp, `--series-fitness`/`--series-fatigue`, `--shadow-overlay`, `--warning`). **Every theme defines the full set**, or tokens fall through to `:root` and mix palettes.
- A theme is a `html[data-theme='name']` block. Themes: `slate` (default, also on `:root`), `light`, `midnight`, `mintberry` (easter egg: hidden until "Mintberry Crunch Labs" in Preferences is clicked, which sets `mintberry_unlocked`; discovery state, not access control).
- **Adding a theme**: copy the block, add the id to `UI_THEMES` in `server.ts` and `UiTheme` in `types.ts`.
- Stored as `ui_theme` (validated, it lands in an attribute). Mirrored to `localStorage` only as a paint-time cache applied in `main.ts`; the DB is the source of truth.
- **No literal surface colours.** `--surface-2` is the one colour for "panel inside a card". A panel that means something gets a 2px left border, never a tinted fill. Scrims are the exception (`rgba(0,0,0,…)` in every theme). Hover uses `--raise`. On light themes `--raise-*` darkens.
- **Twelve components have scoped `<style>` blocks** (`WorkoutDetailPanel`, `TitleBar`, `PauseDialog`, ...). Theme work must sweep `.vue` files too, matching computed values, not just hex lists.
- **`premium.css` is loaded after `style.css`** and wins: `style.css` owns layout and tokens, `premium.css` the look. Modern sans, space, no animation, skew, glow, control gradients, all-caps titles or serif (all tried and rejected). `--font-numeric` (Inter Tight) for titles (600, card titles 1.1rem) and numerals (400); `--font-main` (Inter) for UI; eyebrow labels Inter 600 ~0.68rem uppercase tracked.
- **`--warning`** is the colour for attention and the paused state, always with an icon (amber `#f59e0b` on dark themes, `#a16207` on light/mintberry). Never a literal amber for a warning; data scales (score bands, RPE, priority) and map overlays keep their own colours. PauseDialog's filled button keeps its darker literal amber (white text needs it).
- **Radius tokens** only (`--radius-xs/sm/md/lg/pill`); `50%` for circles.
- **Metadata is typography**: workout types, RPE, feeling, scores carry only `color:`, no filled pills. Exception: `.zone-badge`.
- **One filled button per screen** (route cards are a deliberate exception). Labelled outline pills (Route planner, Coach's view) get a half-strength accent edge (`color-mix(... 45%, transparent)`) with the icon in full accent, full edge on hover / while open: a full-strength edge shouted. Text buttons carry no trailing icon; use Font Awesome, never literal glyphs like `✓`.
- The accent is for actionable things only, and must not collide with the zone ramp (no green/cyan/orange/red). Zone hue order is fixed per theme; only lightness moves.
- `font-variant-numeric: tabular-nums` on `body`. Positive letter-spacing only on small uppercase labels.
- Week cells carry no type colour of their own (icon + label only); selection is an outline.
- **Phones (≤640px)**: grid `minmax(0, 1fr)` plus `min-width: 0` on columns/cards (a plain `1fr` overflows). Below 480px week cells show only the icon. `.app-container` needs `width: 100%`.
- Dialogs: big ones (Training Profile, Connections, Preferences) use the `tp-*` dialog; small ones are 400px.

## App header (`components/layout/AppHeader.vue`)

- Browser: a card above the dashboard. **Electron: teleported into the title bar** (`#titlebar-menu-slot` in `TitleBar.vue`), height `--titlebar-h` (56px) on `body.is-electron`, used by every offset. macOS `trafficLightPosition { x: 16, y: 21 }`. Empty header space stays draggable.
- Focus ring and tooltip only after keyboard navigation (`keyboardNav`), because something outside the app focuses the first button at launch.
- Status items (label over value, each a button with a data tooltip): **Garmin** (warns when disconnected or last sync > `STALE_SYNC_HOURS` 48), **AI coach** (preset name, "Updating…", fallback model in tooltip), **Heart rate** (warns by the same rules as backend `buildHrCalibrationLines()`, shared frontend logic in `utils/hrCalibration.ts`), **Power** (FTP; only with an FTP or recent power ride; hidden on phones and whenever the status row overflows: `fitStatus()` measures it with a ResizeObserver and brings Power back only once the width it needed fits), **Training · Paused**.
- Actions: `fa-user-gear` (Training Profile), `fa-wrench` (Preferences), plus a labelled "Route planner" / "Dashboard" pill.
- ≤820px: status row under brand, never wraps (`flex-basis: 100%`, not `width`).

## "?" help panels (`components/ui/HelpPopover.vue`)

On Trend, AI Training Plan, Free Training and Recent Rides. Teleported, `position: fixed`. **They state the app's rules as facts: update them when a rule changes** (score bands, readiness, form bands).

## Trend card (`components/trend/`)

- **The athlete's own view, computed client-side in `utils/trainingLoad.ts`.** The backend computes the same numbers in `ride-metrics.ts` (a mirror: change both together) for one purpose only, the COACH'S VIEW DATA block of the plan / free prompt, as percentages of base. **Never the form word or the card's advice for it** ("Recovery comes first" would be a back-off signal outside READINESS, gotcha 18). The prompt tells the model that block never changes the training; don't feed these numbers to any other part of the prompt without deciding that on purpose.
- **Load = Edwards zone TRIMP from Garmin's zone split** (not the Velomate HR profile, so a miscalibrated profile cannot inflate it). No split → whole ride in the zone of its average HR; no HR at all → zone by power IF (`zoneFromIntensity()`), else Z2. HR dropout (`hrGapMinutes()`: split < 90% of ride and ≥ 10 min missing) fills the gap the same way; the backend mirrors this (`hr-dropout=N`).
- Fitness/Fatigue = EWMA over 42/7 days from the first stored ride. **Form = yesterday's fitness − yesterday's fatigue**, labelled by intervals.icu bands as % of fitness (`FORM_BANDS`, also used by the help text). "Early days" before 42 days of history; at ≤2 rides/week the outer bands are renamed (`LOW_VOLUME_LABELS`).
- One chart (`TrendChart.vue`): fitness/fatigue lines over weekly stacked zone bars in **average daily load** (same unit as the lines, one y-axis). Form is the shaded gap between the lines. Feel and Plan rows under it. Click a series to hide it (persisted in `trend_hidden`); range (3M/6M/1Y/Custom), table toggle and fold are persisted too. Range and table toggle sit in a toolbar on top of the chart (they change only the chart/table, so not in the header); the header holds today's three numbers, the Coach's view pill and the fold.
- One data tooltip style for the whole app (`.trend-tooltip`, in `premium.css`). The card is `z-index: 2`. Elsewhere it is `components/ui/DataTip.vue` + `useDataTip()` (one shared, teleported instance mounted once in `App.vue`, that flips above its element when there is no room below); the route map's Leaflet tooltips carry the same markup inside a bare `.rp-tip` frame. Never a native `title` for data.
- **Rides have an inline details block** (`ActivityItem.vue`), not hover tooltips: power, zones, HR warning, feeling, coach score. A ride with power gets a fourth stat on the card. The coach score sits only on the ride that completed the session (`ActivitiesCard` mirrors `bestRidePerDate()` in plan mode, free mode uses `completedActivityId`).

## Frontend architecture (Vue 3 + Pinia + Vue Router)

### Routing (`frontend/src/router/index.ts`)
`/setup`, `/profile-setup`, `/`, `/routes`, plus catch-all. `beforeEach` inits `auth` + `settings`, then: not logged in or AI not configured → `/setup`; setup incomplete → `/profile-setup`; else away from setup screens.

### Pinia stores
- **`auth`**: `isLoggedIn`, `showMfa`; `refresh()` polled every 30s.
- **`settings`**: AI/app settings; `setupComplete` comes from the DB, never localStorage.
- **`recommendation`** / **`freeTraining`**: same state-machine shape (`not-configured | no-plan/no-suggestion | loading | loaded | error | paused`).
  - Explicit `refresh()` is one continuous busy state (`refreshStep` `'garmin'` → `'ai'`), resolves only after the new plan is in, returns a `RefreshOutcome` (incl. `'unchanged'`). Failure detection (`regenerating` false with `generatedAt` unchanged) only for refresh, never for the mount-time poll.
  - Polls continue while `regenerating` is true, up to `POLL_HARD_CAP` (10 min), **also after a new `generatedAt` arrived**: a change made during a run queues a follow-up, and the plan that just landed predates it. `isRegenerating` counts running polls, so the first of two to end does not switch it off.
  - `fetchCached()` never blanks loaded data; it only enters `'loading'` when nothing is shown. A failed explicit refresh keeps what was on screen too (only the toast says it failed).
  - `settings.reload()` never overwrites trend or theme fields written since the reload started.
  - While regenerating, card content is dimmed (0.6) and sync/dismiss disabled; one spinner (the refresh button) with a quiet "Updating…" label left of the header buttons (never between them: the buttons must not move). The refresh button then stops the update (cross on hover): `cancel()` aborts the Gemini request server-side (`AbortController` per mode, also a retry wait; no fallback model, follow-up dropped) and ends the polls at once (`utils/pollCanceller.ts`).
- **`checkin`**, **`profile`**, **`activities`** (`loadFromDb()` fast, `syncFromGarmin()` full).
- `useClock()`: one shared minute timer for "now"/"today". `DashboardView` reloads from the DB every 10 minutes.
- First paint is gated (`utils/boot.ts`): fonts + first data load, 1.5s timeout.

### Views
- **`SetupView`**: checklist that opens `SettingsPanel`.
- **`ProfileSetupView`**: HR profile, training mode, long-ride days, goals, auto-pause; also a dashboard modal (`modalMode`).
- **`DashboardView`**: header, `ActivitiesCard`, `AiPlanCard` **or** `FreeTrainingCard` (only the active mode's store is loaded; watches `settings.freeTrainingMode`). Opens header dialogs from `/?dialog=profile|preferences|settings`.

### Key helpers
- `buildWeekWindow(plan, startOffset)` (`utils.ts`): rolling 7-day windows from today (offset 0 and 7), **not** calendar weeks (tried and reverted). Missing dates become placeholders, never fabricated rest days.

---

## HR zones (`calculateDefaultZones(lthr, maxHr)` in profile.service.ts)

```
z1: 0 → round(lthr*0.65) · z2: +1 → round(lthr*0.80) · z3: +1 → round(lthr*0.89) · z4: +1 → lthr · z5: lthr+1 → maxHr
```

## Power meter

Power is **supplementary to heart rate, never a replacement**: the athlete rides bikes without a meter too.

- `normPower` / `max20MinPower` per ride from Garmin's summary; NULL = no meter.
- **FTP lives in `settings`, not the `profile` row** (that row is INSERT OR REPLACE'd by code that knows nothing about power). It follows Garmin (`fetchGarminThresholds()`) until the athlete types another value; Garmin's own value or an empty field follows Garmin again. The 95%-of-best-20 estimate is only a suggestion, offered only when > 3% **above** the FTP. The form only sends `ftp` once touched (`ftpTouched`).
- Prompt: a `power` column per ride (IF computed in code), `{{POWER_PROFILE}}` with an FTP CALIBRATION line when 95% of best 20 > FTP × 1.03. Empty for athletes without power.
- **Power without HR**: an all-zero zone split is "no data", never zero load; the ride line says `hr=n/a`; `buildTrainingLoadBlock()` counts it as hard at IF ≥ `HARD_RIDE_IF` (0.85, 20+ min).
- **Deliberately not done**: power targets on Garmin workouts, power-based load for rides with HR. Revisit only with a reason that survives "the athlete rides more than one bike".

## Workout sync to Garmin (`syncAndScheduleWorkouts()`)

- Requires a Garmin session; profile via `getStoredProfile() ?? loadProfile()`.
- Only planned types (`SYNCABLE_TYPES`), today..today+6; none → `NothingToSyncError` (409). There is no fallback to "all five types": it put five workouts on today and removed the real week. The frontend's `canSync` uses the same rule. AI `structure` after `sanitizeStructure()`, else `FALLBACK_STRUCTURES` (reported as `usingFallback[]`).
- One sync at a time (`oneAtATime()`, plan and free share it): two at once each deleted only what they had listed. The library is read page by page (`listAllWorkouts()`), not just the first 100.
- A LongRide with exactly one work block uses `LapPressDuration`; everything else `TimeDuration`.
- **Old `"Velomate - ..."` workouts are deleted after the new week uploaded, never before**; a failed upload rolls back this sync's uploads. Free-mode workouts are recognised and kept: by id (`garmin_free_workout_ids` / `garmin_plan_workout_ids`), with the old name rule only for workouts uploaded before the ids were kept. A free re-sync replaces a same-named workout only when it is not a plan one.
- A scheduling failure after upload returns `scheduleError` instead of failing.
- `DEV_WORKOUT_DUMP=true` dumps workout JSON to `./tmp/garmin-workouts/`.

---

## Coach's view (Trend card; `review.service.ts`, `TrendCoachView.vue`)

"How am I doing?" as a rider, over the months. **Written in the same call as the plan or free suggestion**, as the
last output key `coachView` (headline, progress, goingWell, ahead): no extra AI request, and it follows every
regeneration (daily, after a ride, a rating or a check-in). No button asks for it; the panel re-reads it
(`GET /api/review`) when the active mode's `generatedAt` changes and says "Updating with your plan" meanwhile.
When no update is coming (paused, no plan yet, a synced free suggestion) the panel says what brings the next one.
- **Static rules** in `shared/coach-view.md` (`{{COACH_VIEW}}` in both system instructions, so the cached prefix
  stays byte-identical). **Data** per call in the athlete turn: `{{COACH_VIEW_DATA}}` from `buildCoachViewContext()`
  (`shared/coach-view-data.md`), or a `coachViewOffBlock(why)` (then `coachView` is null): under 3 rides, when its data
  fails, and on an `ACTIVITY_WINDOWS` retry after truncation (the whole output budget goes to the plan). The block
  says it never changes the training; the key-order note says coachView is written after the plan.
- `storeCoachView()` after a successful generation; a missing or empty `coachView` keeps the previous one. The
  block's data failing (`coachViewContext()` catches) never costs the plan.
- **UI**: a labelled pill beside Fitness / Fatigue / Form **replaces the chart in place, at the chart's measured
  height**, toolbar included (folding closes it). Three columns (Your progress / Going well /
  From here); "Show the figures" swaps the text for the ride figures (three columns, "Last 6 weeks" against the
  dated period before) in the same space. Both are laid out in one grid cell (the hidden one invisible), so
  switching never changes the height, also when the view opened without a measured chart height (card folded).
- **"How am I doing", not a restatement**: the card already shows today's numbers and form word, so the rules
  forbid repeating them. Insight comes from development: base 1, 3 and 6 months back, % of the year's best,
  last 6 weeks vs the 182 days before (`periodStats()`, `RECENT_DAYS` 42 = fitness's window), incl. speed at heart
  rate. Every claim of improvement needs both sides; a first power meter is said outright to show no change.
- **Everyday words**: the card's index numbers never reach the model (it kept writing "to reach 48"); changes go
  as percentages ("CHANGE IN BASE OVER THE LAST MONTH: 29% more base"), not fractions (the athlete's preference).
  The comparison says "last 6 weeks" / "before", not RECENT / BASELINE (the model repeated "baseline").
- **Tone is load-bearing** (the athlete's rule, after rejected versions: graded aspects, bullets, a recap of the
  card): motivating flowing prose, positive wording, honest substance, never blame or a guessed reason. No
  copyable example sentences in the rules: flash-lite pasted one verbatim when it was untrue.
- The coach scores in the figures come from `coachViewContext()` in gemini.service (plan day via
  `bestRidePerDate()`, or the free suggestion a ride completed). The test report shows each athlete's view.

## Daily check-in

- Per **day**, local only (Garmin has no field), same 1-5 feeling scale as post-ride feeling. Not RPE.
- **Only ever today** (`upsertCheckin(localDate(), …)`); re-submitting corrects it.
- Selecting a face writes nothing; Save does. `answeredToday` compares the check-in's date with today, and the strip reads it again at midnight (a window left open overnight showed yesterday's answer). Sits at the top of the training card in both modes. Never a modal, never nagging.
- **Clear is not "Normal"**: `DELETE` removes the row; re-plans only when something was removed.
- `POST` skips regeneration when feeling and note are unchanged.
- The note is the channel for non-cycling activity (Velomate imports cycling only).
- `CHECKIN_NOTES`: a check-in **outranks** HR/volume inference; **a missing day carries no information**. `buildCheckinBlock()` returns `''` when empty. `CHECKIN_HISTORY_DAYS` is 14 **days**, not rows.

### `triggerAdaptiveRegen(context)`
Called by check-in, check-in clear and ride feedback. Non-blocking, returns `regenerating`. Declines only without an API key or while paused. **Not gated by `instant_score_on_new_activity`**: that setting is for automatic paths only. Before adding a caller, ask whether a human pressed something. Returns **`replacedSyncedWorkout`** in free mode so the UI can warn about an orphaned Garmin workout; don't drop it. Both check-ins and ride ratings show it (`composables/useReplacedWorkoutWarning.ts`).

## Training pause / resume

`POST /api/training/pause` sets `training_paused`, `paused_since`, `pause_reason`. Resume counts rides during the pause, records the window in `pause_windows`, clears pause state and regenerates with pause context. Auto-pause via the auto-check. `GET /api/recommendation` returns `{ paused, pausedSince, pauseReason }`.

---

## Free training mode

One dateless "best next workout" instead of the 14-day plan, toggled under Training Mode in `ProfileSetupView`. A parallel track: `free_suggestion` table, `buildFreePrompt()`, `syncFreeWorkout()`, `FreeTrainingCard.vue`, `freeTraining.store.ts`, `/api/free-training*`. Shared prompt blocks and builders are reused.

- **The plan is never destroyed**: `recommendation` and `free_suggestion` coexist; never clean up one while the other is active. Toggling resets `gemini_last_generated`.
- **Lifecycle**: `open` → `synced` → `completed` → scored next generation. `dismissed` = rejected or synced and never ridden; `superseded` = the athlete asked for another; `expired` = an automatic regen replaced it. `insertFreeSuggestion()` keeps at most one `open`/`synced` row.
- **`superseded` vs `expired` matters**: the prompt reads rejection as a reason to stop offering a type. Only explicit refresh passes `athleteRequested: true`, which records the suggestion on screen *at that moment* (`rejectedSuggestionIds`); whichever run lands next marks exactly those `superseded`, everything else `expired`. (Tied to "current when the run lands", a refresh during an automatic run marked the wrong one.) `expired` rows are left out of the prompt (`getFreeSuggestionHistory(depth, true)`).
- **Rest is not a valid suggestion** (schema omits it, STRICT RULES forbid it, `_attemptFreeGeneration()` rejects it). Recovery goes in `coachNote` with `low` priority. `buildCheckinNotes(freeMode)` is mode-aware for this reason. `buildPreferenceLines(freeMode)` drops the long-ride-day instruction.
- **Ride matching** (`findRideForFreeSuggestion()`): first ride on or after `syncedForDate` **that started after the sync** (local time via `localDateTime()`). Forward-looking on purpose.
- `syncFreeWorkout()` stamps today into `syncedForDate` and the workout name, and only deletes an exact name clash.
- The coach note sits directly under the check-in.
- **Auto-check** (`runFreeAutoCheck()`): sync → settle synced suggestion → regen on completion (gated) → `maybeAutoPause()` → regen if >23h stale. The first suggestion is never auto-generated; **a `synced` suggestion is never replaced on staleness alone**.
- `syncActivitiesFromGarmin()` stamps `last_plan_activity_date` from the latest ride, since free mode has no completed plan entries.
- `requireMode(res, wantFree)` returns 409 for the inactive mode's routes.

---

## Route planner

A separate view (`/routes`) sharing only the Garmin session and AI key with training. Pick a start, bike type (road/gravel/mtb) and distance; get loops built around **Komoot Highlights**, drawn by cross-referencing **Garmin popularity routing** with **Komoot routing**. Own router file, lazy-loaded chunk (Leaflet), own stylesheet. The planner reads the coach (training fit, Match my training, Send with workout); the only thing that reaches the coach is a ridden route's name and unpaved share on that ride's line (see "Coach and planner joined"). Nothing the planner does changes the plan.

**Popular is not the same as worth riding.** Highlights and surface decide the line, not just the score (see memory: route quality).
- **`crossReference()`**: every loop is routed by all engines and compared **stretch by stretch** (stop to stop). Highlights passed, unpaved km (`UNPAVED_KM_VALUE`: positive for gravel/mtb, negative for road), extra km and a bonus for Garmin's line by the planner setting **`routing`** (`ROUTER_BONUS`): `garmin` +1.0 (about one clustered highlight or 1.5 km more unpaved; the default since 12 Dec 2026: the athlete finds Garmin better at the way there, Komoot for the highlights), `both` +0.25 (`POPULAR_BONUS`, ties only: the behaviour before), `komoot` -1.0 (the mirror). Before the default changed about half the stretches were Garmin's (1447 of 2809 over 189 loops on the Pi). Variants are chosen over the whole loop (small DP) and only swapped where the arriving line's stop point lies within 25 m of the other line (`SWITCH_GAP_M`, measured to its segments, looked for only up to that line's own stop so its highlight is not skipped; `joinAt()` picks the line up at that nearest place). At 60 m between stop points the join could cut across a path closed to bikes. The cross-reference log line counts the swaps that were possible: near zero on real loops means 25 m is too tight.
- **No straight pieces no router drew**: cutting a stub joins where the way in and out are still the same road (`withoutSpans()`, used by `cutStubs()`, reshape and reverse), never the nearest kept points (that drew diagonals across junction corners). A stretch spliced into a kept line (reshape, `offTheAsphalt()`) must start and end on it within 25 m (`endsMeet()`); `routeStretch()` (reshape, reverse) asks Garmin first with `routing: 'garmin'` (read from the saved form, `routingPref()`), Komoot first otherwise, then the other, else 422. With `routing: 'both'`, `POPULAR_BONUS` decides ties only; raising it brings back the efficient road.
- **Density is the quality measure**: `markDensity()` counts distinct neighbours within 500 m (`close`) and 1.5 km; `densityWeight()` 0.25 (alone) to 1.5. Used in `highlightValue()` and the ranking (`quality` per 10 km).
- **`addDetours()`**: highlights up to 1.5 km off the line become stops (at most 8, `DETOUR_MAX`); the base loop is fitted to 88% (`FIT_AIM`) and may grow to 110%. A turn-off costs the cheaper of out-and-back and a **way around** (`turnOffCostKm()`: leave the line up to 2 km before, rejoin up to 2 km after, never skipping a stop, earlier turn-off or passed highlight): a gravel strip beside a straight road is a few hundred metres more, not 2 km.
- **Out-and-back**: `sticksOf()` / `retracing()` remove stops beyond > 400 m of doubled road (unless the beyond part is ≥ 4× longer). **`cutStubs()`** removes 40 m-5 km in-and-backs from every router line (`STUB_MAX_M`), and again after joining. `fitLoop()` only keeps a dead-end loop when nothing better exists.
- **Same road twice** (`doubledKm()`, the athlete's rule: back and forth is fine, not over exactly the same path): road within 25 m ridden twice, beyond 500 m (`SAME_ROAD_OK_M`), outside the first/last 2 km (`HOME_ROAD_KM`). Costs `RETRACE_COST` in fitting, forbidden in detours, marks down in ranking. No roundness penalty (it made circles).
- A loop stays in its own compass directions (`home` in `fitLoop()`).
- **Shape constants** `TURNAROUND_SHARE` (0.19) and `REACH_SHARE` (0.28) are tuned together against the athlete's own gravel tracks. Re-measure with `activity_track` before retuning.

**One generation (`runGeneration()`) makes two kinds of route:**
- **Highlight routes** (`source: 'ai'` or `'highlights'`): up to 11 candidates per compass direction (Komoot's order is popularity; an overall top-N sends every route the same way). The AI picks *which* highlights; code orders (`orderLoop()`), routes, cross-references, fits (`fitLoop()`, ≤6 rounds, within 10%, `FIT_CONCURRENCY` 3), adds detours. One extra route is requested (`EXTRA_ROUTES`) and the weakest dropped.
- **Garmin popular loops** (`source: 'garmin'`, best 2): round trips in four directions, within 20% of distance; gravel/mtb need `MIN_UNPAVED_SHARE` (25%/35%); an unknown surface fails it. `finishGarminTour()` asks the surface even when the altitude call fails, and Garmin's "N% unpaved" without readable sections leaves the surface unknown (never all paved).
- Both measured by `highlightsAlong()`: every pool highlight passed (point 60 m; segment followed, middle within 50 m; a name counts once per 2 km). Ranking: quality per km, marked down for distance miss, `surfaceFit()` and doubled road.

**Routes arrive as they are drawn**: each finished AI route is put in `partials` (provisional: named by
`fallbackNaming()`, negative id, not stored) and returned by `GET /api/routes/progress`; the view jumps to
Suggestions on Generate and fills the list from it (`batchRunning`), cards of provisional routes have no actions.
The final batch (AI names, ranking, the spare dropped, Garmin's loops) replaces them; the route on screen stays
selected (matched by its line).

**The AI decides, code computes**: never asked for geometry, returns ids only.
1. **Select** (`prompts/routes/system.md` + `request.md`, temperature 0.7; the prompt describes the list order `formatCandidates()` builds: per direction, unpaved first for gravel/mtb, then own sport, then Komoot's rank; change both together; 60s per model with a successor: Hydrogen needs 21-29s, and missed 45s twice in a row). `ALREADY USED` lists earlier highlights.
   **Wishes come before variety**: a wish naming a place or direction sends every route there. The answer's `wishIds` (first key) are the highlights the AI read the wishes as; `holdWishes()` adds one to a set without (or, with `SPREAD: yes`, to the first set when none has one), `fitLoop(…, pinned)` never drops the last of them (not for distance, not as an out-and-back), the spare dropped is never the only wish route, and without spread a Garmin loop is shown only when it passes one. **Spread over directions** (planner settings, `spread` in the form and the request, default off) puts variety first: one route follows the wishes. Exists because "richting Kampina" got one Kampina route of five (12 Dec 2026). Routes that all go to one place must still differ in the way there and back, and the prompt asks for the full ROUTES WANTED (a single-highlight wish got 4 of 6, then 3 after the same-roads check); the setting says "at most" and the form "Up to N AI routes". **Must never fail silently**: ids as bare numbers at line start, `generateJson()` `repair`, one retry on the fastest model, then `fallbackPicks()` in code.
2. **Name and describe** (`describe-*.md`) last, from what each finished line passes. `quickMs` 25s, `fallbackNaming()` on failure, matched by number or order. **`borrowed()`** re-asks (then computes) a name that uses words from another route's highlights.

`generateJson()` (gemini.service.ts) does not write `gemini_last_model`.

**Adventure mode**: `ridden.service.ts` fetches GPS tracks of stored outdoor rides (once per ride, 40 m, `activity_track`) and builds a 40 m "ridden before" grid with saved routes (`buildRiddenIndex()`). New candidates first, known km cost `FAMILIAR_KM_COST` × `familiarity()`, known highlights worth `KNOWN_STOP_VALUE`, all-known routes rank at half. `newShare` shown whenever tracks exist. Tracks are fetched after every successful Garmin sync (`linkRiddenRoutes()`, 15 per sync, one at a time, 45 s budget) and in bulk by an adventure generation; `syncActivityTracks()` is single-flight, and a caller wanting more than the running fetch (the bulk run during the post-sync one) gets one run chained after it. A 4xx answer is stored empty (asked again after a week); a 401/403/408/429, 5xx or no answer writes nothing and stops the run. **Tracks never reach the AI** (only `new` / `ridden Nx`).

**Gravel means unpaved** (`WANTED_UNPAVED_SHARE` 0.5 for gravel): a third line per stretch from Komoot's mtb profile, `looksUnpaved()` marks highlights by name (`UNPAVED_WORDS`) or recommenders and the AI sees an `unpaved` column. A gravel/mtb route is judged on its unpaved share everywhere.

**Finishing passes:**
- **`settleDistance()`**: outside 95-108% → anchors + stops scaled about the start (`fitAnchors()`), taken only when closer, no more doubled road, keeps 85% of highlights; else a second round of turn-offs.
- **`roughen()`**: gravel/mtb under 80% of the wanted unpaved share is redrawn with "more unpaved" knobs, taken when +6 points unpaved without losing on doubled road, highlights (75%) or distance.
- **`offTheAsphalt()`** (right after `roughen()` and under its conditions: never road, not in a flow-session generation, not on a "more paved" rework): the two longest paved stretches of ≥ 2 km (`PAVED_RUN_MIN_M`, found again after each change) are routed once more through up to 3 unpaved-looking highlights beside them, keeping the stops on the stretch; only that stretch changes (`spliceTour()`, whose `komootVariant` is the spliced line too, never the old one). Taken when it adds ≥ 0.5 km unpaved, every extra km buys at least one unpaved, the line is worth no less, rides no more road twice and stays in the distance band. Exists because a 46%-unpaved loop rode 3.5 km of straight asphalt with gravel strips beside it.

**Rework** (`tiltFor()`): More unpaved / More paved / More highlights / Shorter / Longer. Shape held by anchors (`anchorsOn()`, ~1 per 7 km); Longer/Shorter use `fitLoop()` from the route's stops. **Custom** (`wish` ≤ 200 chars, `interpretWish()`, `prompts/routes/rework-system.md`; the CURRENT ROUTE line gives the direction of its farthest point, in the compass words the highlights are grouped by): the AI answers only in knobs (`change`, `distanceKm`, `include`, `avoid`, `summary`); code checks every id and number. A suggestion is replaced in place; a saved route stays and the new version joins the suggestions.

**Editing a saved route** (works like Garmin's course editor):
- The line hangs on `waypoints` (`viaPointsOn()`: stops and turn-offs merged under 300 m, gaps over 3 km (`VIA_MAX_GAP_M`) filled). **Stored points are never merged, filtered, re-sorted or filled afterwards** (filled on read, a removed point came straight back). They are placed on the line by forward search (`locateVias()`, `nearestFrom()`), the same way in the UI and the reshape.
- Reshape routes only from the previous via through `to` to the next; the rest stays exactly. **Remove** (`removeIndex`, a click or right-click on a handle opens "Remove point") routes from the previous via straight to the next, as Garmin's editor does; refused for the last point and when its neighbours meet (a loop's ends). **Add** (`insertAt`, a click on the line) puts a via on the line where it was clicked, between its neighbours in riding order; the line, metrics and Garmin course link stay (refused within 25 m of another via or 300 m off the line), undo removes it. Click or drag is decided by the pointer's own movement before ring snapping (a click beside a ring used to move the point onto it); the menu opens after the click, or the map's click handling closes it. U-turns at the joins (`JOIN_TURN_M`) are cut, pre-existing ones stay, and never one with a via point or the start on it (`PIN_ON_LINE_M`): the neighbouring points stay exactly where they are (cutting one moved the point before a dragged one along). Metrics re-measured, name kept, Garmin course link dropped.
- Rings = nearby unpassed highlights (`/nearby`, plus the view on pan/zoom via `highlightsInView()`); drops within 22 px snap.
- **Undo/redo** in memory, up to 50, per route; dropped on restart and when sent to Garmin (undo would orphan the new course). `editHistory` in `GET /api/routes`.
- **Done / Cancel** (the athlete, Dec 2026: changes count only after Done): every change is still written as it is made (the next one routes against it), but the first change of a session stores the line as it was (`editBase` column, `beginRouteEdit()` in reshape, reverse and undo/redo). Done (`edit-done`) clears it; Cancel (`edit-cancel`, card and map) writes it back, Garmin course link included, and drops the session's undo steps. Leaving edit mode any other way (another route, a generation, another tab) counts as Done; sending to Garmin confirms it (`forgetRouteEdit()`) and ends edit mode in the store. Edit-cancel answers `putBack`; Cancel after changes that were confirmed meanwhile says so ("Nothing to put back"). A route left mid-edit (reload, restart) comes back in `editing` of `GET /api/routes` and opens in edit mode again.
- **Reverse** re-routes through the via points in reverse order (`reverseRoute()`, `routeStretch()`), never flips the line (one-way streets). A route whose ends lie > 300 m apart moves its start to its new first point (label from Photon); undo restores it. Loops keep their start.
- An edit or reverse without Komoot's pool re-measures the stored highlights on the new line (`storedHighlightsAlong()`) and drops those no longer passed.
- `isRouteBusy()` (reshaping or sending): Send to Garmin, Send with workout and delete return 409 meanwhile; one upload per route at a time (`beginSend()` refuses a second). A suggestion being sent when a new batch lands is kept (`replaceSuggestedRoutes(routes, keepIds)`).

**Surface per point** (`surfaceLine`): `simplifyWithSurface()` keeps every point where the surface changes, so the
stored line says exactly where a stretch begins. **Singletrack** (`single`, letter `s`) comes from Komoot's way
types (`_embedded=way_types`, `wt#trail_d1..d5`, unless the surface is paved or cobbles; `surfacesAlong()`): only
per point. In shares and everything computed from them it is `trail` (`shareGroupOf()`, `isUnpavedSurface()`),
so it changes no scoring, pace or unpaved share; it is there to be seen (the athlete, Dec 2026: a gravel ride
through technical MTB ground). Komoot's way types miss many MTB trails (the MTB route through the Loonse en
Drunense Duinen is "path, sand" in every profile), so **`markMtbTrails()`** lays Komoot's MTB trails over the
surface: highlights with category `mtb_park` (asked with `fields=…,categories`, `Highlight.mtbTrail`; sport `mtb`,
around a 0.05° grid point so routes share the answer), their line from `/v007/highlights/{id}/coordinates`
(`fetchHighlightLine()`, cached a week); a stretch whose middle lies within 12 m of one and runs along it (35°)
becomes `s` when it was `t` or `u`. Part of `checkSurface()` and `fillSurfaceLine()` (`trailsChecked`, level 2;
a route with Komoot's surface already only gets the trails). OSM was considered and dropped: the public
Overpass servers were down or full and ask apps to run their own; a provincial extract on the Pi was not wanted. Garmin tells paved / unpaved only, so `surfaceChecked` says whether the line is
Komoot's throughout (`RoutedTour.surfaceChecked`, set by `routeThrough()`). **No pop-in**: `checkSurface()` lets
Komoot follow every line before it is shown or stored (generation incl. Garmin's loops and the provisional
routes, rework, an edit's stretch in `routeStretch()`, reverse, import), so the map never draws it coarse first and
changes colour after; `backfillSurfaces()` (single-flight, one route at a time, a minute after startup and on
`GET /api/routes`, each route at most once per 6 h, busy routes skipped) does the same for stored routes. An edit
keeps the flag only when both the route and the new stretch had it. The follow uses `routeThrough(…, { quick })`
(one attempt, 8 s) and is skipped once a generation has given up on Komoot (`komootOk`). `komootSurfaceFor()`
tells 'off' (Komoot takes other roads: marked checked, `markRouteSurfaceChecked()`, never asked again for that
line) from a failure (null: asked again later). A fill writes only when the stored geometry is still the one it
followed (`sameGeometry()`, checked with no await before the write). Garmin's gravel/mtb loops are tested against
`MIN_UNPAVED_SHARE` on Garmin's surface and again on Komoot's after the check. Reshape splices old letters + the new stretch's `surfaceAt`;
reverse takes the router's; undo/redo carry it in `RouteLineUpdate`. Routes without it (older ones, or mostly
`u`, or only p/t while the shares know cobbles or gravel: `surfaceTooCoarse()`), or not `surfaceChecked`
(`surfaceNeedsFill()`), are filled when selected via
`fillSurfaceLine()`: Komoot follows the stored line (a point every 500 m, matched within 25 m, looked for at most
1.5 km ahead of the last match, or a loop crossing itself matches the later pass), used when it follows 60%+;
where it passes a point by, the route's own letter stays, else Garmin's paved / unpaved. When Komoot cannot
follow, Garmin's replaces the line only when the route's own is too coarse. The shares are measured again from
the result. Written only while the point count still matches.

**Edit-mode profile** (`ElevationProfile.vue`, `editing` prop): highlight badges above it at their km (merged
within 58 px, amber triangle when outdated, hover marks the point on the map) and a surface strip with a legend
below it. Legend says "Unpaved" for `t`: Komoot's trail group and Garmin's unpaved both land there. The legend
(`SurfaceLegend.vue`, also on the card) shows each surface as a piece of the map's line, colour and pattern.

**Highlight age** (`fetchHighlightDates()`, `highlightDates()`): the list endpoint has no dates, so per highlight
`/v007/highlights/{id}` (`created_at`), `/tips/` and `/images/` (first page only, not date-sorted, so
`lastActivityAt` is a lower bound). v007 refuses a plain `application/json` Accept (406): send HAL. Only for the
selected route's highlights, 4 at a time, stored a month. `highlightAge()` marks a highlight outdated after
`staleMonths` without activity (the planner's gear, number input). **The athlete's own ride counts as activity**:
`riddenAt` (latest ride whose track passes within ~60 m, `lastRiddenPast()` on a cached grid of all tracks) resets
the clock, because in a quiet region Komoot's tips say little (Nov 2026: 70% of the home pool was quiet for 18+
months, and half of those had been ridden that month). The store asks a route's dates again after an hour.
Outdated is `isStaleHighlight()` in `services/highlight-age.ts`, a mirror of the frontend's `quietMonths()` /
`isStaleHighlight()` in `utils/routes.ts` (unit-tested side by side): unknown dates are never outdated.
**Generation uses it** (`prepare()`, so rework too), within `STALE_LOOKUP_MS` (20 s; the candidates' dates are
looked up, ~90 highlights the first time around a start, then stored a month): with **Leave them out**
(`hideStale`) the pool loses every highlight known to be outdated (stored dates), then up to `STALE_ROUNDS` rounds
check the candidates that take their places, and density is marked again; without it the candidates get a
`quiet` column (`routes/system.md`, `rework-system.md`: only when a direction has nothing else). With
`hideStale` the edits, the import and the rings (`withoutStale()`) drop highlights known to be outdated from
stored dates only (no Komoot request), and the map, the profile badges and the card's list and count hide them
(`visibleHighlights()`). Never in the ranking or the line's scoring beyond that. On the map an outdated pin is inverted (dark, amber rim, exclamation mark).

**Import** (Saved tab → Import, `ImportDialog.vue`): a Garmin course (`web-gateway/course/owner/` lists them,
`course-service/course/{id}` has `geoPoints`; the detail has no type key, so the list's is used) or a GPX file
(`parseGpx()`: track points, else route points, plain scan). `importLine()` measures it like a generated route
(highlights within reach + 1.5 km, Garmin surface, climbing, `newShare`, via points), stores it as saved with
`source: 'import'`; a Garmin import keeps `garminCourseId`, so it is never sent back as a copy. No AI call.

**Rename** (saved routes): the name is what the course is called when sent; a course already in Garmin keeps
its old name (the toast says so).

**Match my training** (checkbox above Distance, `matchTraining` in the form and the request): the route is
built for the coach's next session (`nextSession()`: today's or the first planned one this week; free mode's
open suggestion). `trainingTarget()` turns its length into a distance at the athlete's pace for the bike type
(a Long Ride aimed at 110%, `LONG_RIDE_AIM`), and `parseRouteRequest()` sets `distanceKm` from it server-side
(400 when there is no session). The select prompt gets a TRAINING line (`trainingBrief()`: intervals want a long
uninterrupted stretch, a Long Ride an even loop), and the ranking multiplies by the training fit (close 0.75,
poor 0.45). `GET /api/routes` returns `training` (label, minutes, `free`, km per type) for the form's hint, and
`GET /api/routes/training` re-reads it right before a generation (the plan may have changed since the planner
opened). A session without a structure of its own counts at the built-in workout's length (`fallbackMinutes()`,
what sync rides); after a ride today, today's session counts as done (also for `nextSession(onDate)` with today's date). While it is on, Distance and Effort are
disabled and show the training's values (Effort the level the distance falls in); the athlete's own distance and
effort are kept aside and put back when it is switched off. A saved "on" without a session loads as off.

**Coach and planner joined** (one ride: what and where):
- **Find a route** in `WorkoutDetailPanel.vue` (a planned session today..+6, or free mode's suggestion) opens
  `/routes?session=<date|free>`; the planner matches that session (`useSession()`, `sessionDate` in the request,
  `nextSession(onDate)`).
- A route made with matching stores `forSession` / `forDate` (columns on `planned_route`). Its card says what it
  was made for and its training fit is held against that session while it is still to ride. **Send with
  workout** (`POST /api/routes/:id/send-with-workout`) creates the course named like the workouts
  (`Velomate - Wed 3 Dec: <route>`) and syncs the session's workout (the plan's week, or the free suggestion for
  today); 409 when the session moved or is gone. Scheduling a course on Garmin's calendar is not done (undocumented).
- **Ridden routes** (`linkRiddenRoutes()`, started, not awaited, after every successful Garmin sync in
  `syncActivitiesFromGarmin()`; one run at a time): rides of the last 30 days (tracks: see Adventure mode), linked to a saved route when
  80% of the route lies within 50 m of the track and the ride is at least 70% of its length (`route_ride`). The
  card lists them (time, rpe, feeling); the coach's score, note and "as <session>" only when that ride completed a
  session (the free suggestion it completed, or the plan day where it is the ride `bestRidePerDate()` would pick).
  The coach's ride line gets `| route="<name>" unpaved=N%` (`routesOfRides()` in `database.service.ts`, not in
  route.service: gemini.service reads it and route.service imports gemini, keep them from importing each other;
  explained in `activity-data-notes.md`).
- **Send with workout** refuses (409) while a plan or suggestion is being generated, syncs the very suggestion /
  plan day it checked, and checks it again after the course upload. A rework keeps `forSession` / `forDate` and is
  held against that session while it is still to ride (the adjustment keeps its own knobs).
- **Per session type** (`trainingTilt()`, `flow: true`, `FLOW_SESSIONS` = Threshold, VO2Max, Tempo; also in
  `settleDistance()`'s second round): fewer, shorter turn-offs,
  the base loop fitted to 95%, an unpaved km worth half, no rougher second try, and highlights count by their
  square root in the ranking. Long Ride, Sprint and rides without a session keep discovering.

**Settings**: the planner's gear (`RouteSettingsDialog.vue`) holds AI routes per generation, the routing preference (Prefer Garmin / Prefer Komoot / Both), spread over directions, adventure mode and the
outdated-highlights months (they apply to the list, the map and the profile); the map's layer button holds
Highlights / Km / Popularity. The map opens with the layers it was left with (`route_prefs.map`, `store.mapLayers`).

**Effort** (`routeEffort()`): riding time vs. the athlete's last 90 days (easy ≤ 0.75 × median, moderate ≤ 1.15 ×, hard to longest, very hard beyond). **Effort as a choice**: `effortScale()` maps levels to distances per bike type; a hand-set distance outside the band resets it to Any.

**Riding time**: athlete's own pace on that bike type (3+ rides), else 25/24/20 km/h, slowed by `SURFACE_PACE`, plus a minute per 15 m climbing. Computed on read (`withEstimates()`); never Komoot's estimate.

**Failures are said** (the athlete's rule: whatever did not go as planned is told, like the AI fallback):
- **Per route**, stored (`issues` column, `RouteIssue`, `withIssue()` on the `RoutedTour`): `komoot-down` (one Komoot failure, Garmin's line as it is; the Line row says so too), `garmin-altitude` (a mixed line without Garmin altitude became Komoot's own), `no-elevation` (`finishGarminTour()` without altitude, or an import without it), `no-highlights` / `type-guessed` (import). Shown in the opened card under the AI fallback note (`WarnNote.vue`, texts `ROUTE_ISSUE_TEXT`).
- **Per generation**, `addNotice()`: Garmin or Komoot stopped answering, adventure mode with nothing to go by, part of the highlight sports failed (`fetchHighlights(…, onMissing)`), routes that could not be drawn (fewer than asked), too few highlights (only Garmin's loops). Kept as `getGenerationNotice()` for a planner reloaded mid-run (`/progress`). A rework returns its own `notice` (warn toast).
- **Send with workout** returns `workoutWarnings` (built-in structure, schedule failed).
- Map warnings for failing popularity tiles or highlights.
- Not reported (deliberately or not yet): route naming falling back, reshape/reverse drawn by the other router, highlight dates that failed.

**Every test generation spends the athlete's AI quota** (two calls, shared with the training plan).

**Data sources (none documented):**

| What | Source |
|---|---|
| Highlights | `api.komoot.de/v006/user_highlights/` (point + radius, `sport`, 100/page) |
| Popularity routing | `POST course-service/course/route/v2?routeType=POPULARITY&courseType=` |
| Garmin round trips | `GET course-service/course/roundTripRoutes/multiple` |
| Altitude | `POST course-service/course/elevation` |
| Unpaved sections | `POST course-service/course/onroute-features` → `unpavedSections`, `unpavedPercentage` |
| Komoot routing + surface | `www.komoot.com/api/routing/tour?_embedded=coordinates,surfaces` (racebike / mtb_easy / mtb) |
| Place search | `photon.komoot.io` |
| Heatmap tiles | `gcx.garmin.com/maptile/popular-routes/{TYPE}/{z}/{x}/{y}.png` |

Garmin paths are called on `connectapi.garmin.com` with the bearer token (confirmed Nov 2026). Course types: `ROAD_CYCLING`, `GRAVEL_BIKING` (not `GRAVEL_CYCLING`), `MOUNTAIN_BIKING`. Komoot calls gravel `mtb_easy`; its surface names are prefixed per profile (`sb#`, `sm#`), strip generically. Every Garmin/Komoot call has a way out; **a Garmin answer without a line is not a failure** (no way through for that bike type), only that round goes to Komoot. `createGarminCourse()` is still unconfirmed and falls back to GPX import, but only after 400/404/405/415/422: a 5xx, timeout or answer without an id is not tried another way (`courseMayExist`), and the athlete is told the course may already be in Garmin. A Komoot highlights answer in an unknown shape on page 0 is an error, never an empty pool cached for 12 h. Importing a course already being imported answers 409.

**Other rules:**
- Suggestions are replaced per batch in one transaction; saved routes are never touched. Delete exists for saved routes only (400 otherwise). A reworked Garmin loop or imported route becomes `source: 'highlights'`. The select call retries once on the fastest model also when its answer has no usable ids (unless the fastest model gave it), before `fallbackPicks()`.
- Effort and training fit are computed on every read (`withEstimates()`), never stored, so they follow the athlete's current fitness and plan, imported routes included.
- Requests to Komoot carry coordinates only; the AI prompt never carries the start's coordinates or label.
- Route cards: the secondary actions (Rework on a suggestion, Send to Garmin, GPX, each with a leading icon, delete on the right; a suggestion's three share one line, never wrapping) on one row, under it the main action filled, full width (Save / Edit / Done, with Cancel left of Done while editing).
- **Height for the list** (the athlete, Dec 2026): the request form folds to one line when Generate is pressed, and only then (the athlete's choice: not on tab switches). That line (what was asked, in a box styled like the fields, chevron at its right) is the form's only toggle, open or folded (a "Fold" link, and then a heading with its own chevron beside the box, were unclear or doubled); no Generate in it: open it to generate. The folded state is kept (`folded` in `route_prefs.form`). Saved gets a search (name, description, start, highlight names, accents ignored, every word must match) and an order (newest, ridden lately, name, shortest) from 4 routes on (`searchRoutes()`, `sortSavedRoutes()` in `utils/routes.ts`, kept for the session only).
- **Leaflet**: path colours are CSS classes, never options (`var()` fails in SVG attributes); overlay colours follow the map, not the theme. OSM tiles darkened by CSS filter in dark themes. Popup content built as DOM nodes (Komoot names are not markup). Dragging uses pointer events on the elements (`touch-action: none`), not Leaflet mouse events; right-click start is off while editing and on touch (`COARSE`). Map layout below 640px is a **container query** on `.rp-map`.
- Garmin's popularity tiles sit in their own pane (`rp-heat`, z-index 420, no pointer events) **above** the route lines: a line that follows a popular road takes its colour, one that leaves it stays blue. On CyclOSM the line is see-through (`.on-cycling`), so the cycle network shows under it.
- The selected line is drawn in runs by `surfaceLine` (`surfaceRuns()` in `RouteMap.vue`, `.is-surf-<letter>`):
  paved solid in the accent, cobbles solid violet, gravel long tan dashes, unpaved short green dashes,
  singletrack red dots, unknown the accent dimmed (patterns shorter below zoom 13: `.is-far`; colours darker on a
  light map, `--surf-*` on `.rp-map`), over one whole casing, not clipped (`noClip`), so the dashes do not jump
  after a pan. The strip under the profile and the legend use the same colours. Selecting a route without a
  surface per point, or not `surfaceChecked`, fills it in (`ensureSurface()`, once per session).
- `ElevationProfile.vue` never scales below 80 m.

---

## Electron desktop shell

`electron-main.js` (CommonJS, guarded by `if (process.type !== 'browser') return`):
- macOS: the app outlives its window; `activate` (dock icon) opens a new one on the same `appUrl`. IPC handlers are registered once at module level (per window they threw on a second window) and act on the sender's window; updater events go to the current window if any.
- Single-instance lock; window 1400x1180 clamped to the work area; frameless on Windows (custom `TitleBar.vue`), `hiddenInset` on macOS.
- Runs the backend **in-process** (`require('./backend/dist/server.js')`); packaged builds use `findFreePort()` and `LOG_DIR` in userData; dev uses 2012. Waits for `/api/status` (`waitForHttp()`). `dialog.showErrorBox()` on startup failure.
- `backgroundColor` matches slate `--surface-0`.

### Auto-update (electron-updater, GitHub Releases `t0r3x/Velomate`)
Packaged only: `autoDownload`, `autoInstallOnAppQuit`, check at startup and every 4h. IPC `update:status` → `useUpdater()` / `UpdateBanner.vue` → `update:restart-and-install`. **`update:check` returns a result** (no event fires for "no update") and answers `{ supported: false }` in dev.

Bump `version` in root `package.json` before every publish (release tag + update comparison). Windows installer is unsigned.

---

## Important gotchas

1. **DB location**: packaged Electron uses the OS user-data dir; dev and packaged share `%APPDATA%\velomate\velomate.db` by default. Point `VELOMATE_DB_PATH` at a copy before experimenting.
2. **No first-plan auto-generation** (see Key invariant).
3. **Gemini truncation**: join all parts; `ACTIVITY_WINDOWS` retry.
4. **No `classifyExecution()`**: completion is binary, quality comes from the AI.
5. **Ride feedback is written to Garmin before locally** (`pushActivityFeedback()` PUTs `summaryDTO: { directWorkoutRpe, directWorkoutFeel }`, then `updateActivityFeedback()`). A failed write changes neither side. Don't reorder.
6. **`getStoredRecommendation()` can return null**: use optional chaining.
7. **UI language is English only.** Code, DB keys, logs may be Dutch/English.
8. **AI branding**: copy says "AI", but `SettingsPanel.vue` names "Google Gemini" where the user needs a key. Internal `gemini*` names stay.
9. **`config.json` is still alive** (`getActiveProfile()`: DB → config.json → defaults). `backend/config.json` in dev/Docker; in packaged Electron (inside `app.asar`, read-only) it lives next to the DB.
10. **Debug endpoints** (`/api/debug/*`) are diagnostic only.
11. **Backend binds 127.0.0.1 by default** (no route is authenticated). `BIND_HOST=0.0.0.0` opts in; `docker-compose.yml` does.
12. **`gemini_model` lands in a URL**: read via `getGeminiModel()`, write via `normalizeModelId()`/`isValidModelId()`.
13. **Shared prompt blocks (`prompts/shared/`) change both modes** and invalidate the cached prefix. Mode-specific changes go in that mode's template.
14. **Prompt rules must be evaluable from the prompt**: every term a rule uses must appear in the data the model receives.
15. **The prompt must not contradict itself**: set ranges in `WORKOUT_TYPE_GUIDELINES` sit inside the STRICT RULES caps; no Recovery after the last interval; Tempo is the permitted step up from an aerobic base. Check the other blocks for the same numbers when editing one.
16. **FREQUENCY and SPACING are plan-only STRICT RULES.** FREQUENCY matches the stated rides/week and must stay **two-sided** (below only when NOT READY, above by at most one). SPACING: no quality sessions (Tempo included) on consecutive days. Both key on numbers in TRAINING LOAD: `RIDES PER WEEK to plan` (plan mode only) and `LONG RIDE when READY` (1.25 × the average ride, the evaluator's own yardstick). **LongRide is also the easy ride between quality days** (`workout-types.md`): with no easy-ride type, high-volume athletes got Rest days instead (4 rides for a 6-a-week pro) or two quality days back to back. Tests on 29 Nov 2026: beginner/recreational 100, intermediate 76-84, advanced 68-72, pro 60-72 before this change.
16b. **SESSION LENGTH** (`calibration.md`, both modes): at ≤ 2 rides a week and READY, an interval session grows to 80-100% of the average ride with Z2 `Run` steps labelled "Endurance" after the WarmUp (and before the Cooldown if needed); `workout-types.md` STRUCTURE SHAPE names them as the one exception to "last interval straight into the Cooldown", and they are not sets. Threshold is 2-3 × 6-12 min normally, up to 4 sets or 20 min blocks (≤ 60 min Z4 in total) for a READY athlete who rides 30+ min of Z4 by choice at rpe ≤ 6; the STRICT RULES cap is 4 sets in both modes. Exists because a weekly 2-hour rider with 60 min of Z4 got a 58 min 3 × 10 Threshold as their only ride (12 Dec 2026).
16c. **Garmin sync failures are said**: `/api/activities/refresh` answers `garminFailed` (warn toast, never "No new rides"), and a plan or suggestion made while `garmin_sync_failed_at` is set stores `garminStale` (`WarnNote` on the card: "rides after … are not in it yet").
17. **Test harness** (`npm test`, `backend/src/test/`, `evaluator.ts` → `report.html`): a LongRide counts as long at ≥ max(60 min, 1.25 × average ride). `--report-only` rebuilds without Gemini calls; `--only=sarah,thomas` reruns some athletes and keeps the others' results. Each athlete may take `TEST_ATHLETE_TIMEOUT_MS` (default 7 min, the app's own Gemini timeout; 120 s timed out on gemini-3.6-flash). Every athlete also gets route planner checks (`route-checks.ts`: Match my training, Find a route per session day, the effort scale; no live routing). A failed athlete's previous JSON is deleted.
18. **`CALIBRATION_GUIDELINES` must stay two-sided.** READINESS lists NOT READY explicitly (check-in 1-2 or rpe ≥ 8 / feeling ≤ 2 in the last 3 days, scores < 60 from doing *less*); everything else is READY and gets a real stimulus. A hard effort yesterday is spacing, not readiness (listing it made the model rest after every session). NOT READY lowers intensity, then duration, Rest only on strong signals, and the window runs forward through the plan. Also load-bearing: the RIDE FREQUENCY bullet, "maintain ≠ easy riding", scores < 60 split by direction, free mode's WHAT-vs-WHEN split. Don't add a back-off rule without checking the READY side still exists. PLAN STABILITY (a) and the Threshold note in `workout-types.md` follow the same split by direction, and the opening lines of both system prompts defer to READINESS (they once listed "HR drift upward over successive rides", a back-off trigger no figure supports and `activity-data-notes.md` contradicts).
19. **`buildHrCalibrationLines()`** flags zones set too low (peak HR > Max HR + 2, or a 60+ min ride averaging above LTHR); the model then trusts rpe/feeling over zone minutes.
20. **Prompt files** (`prompts/*.md`, `loader.ts`): `{{NAME}}` only; `renderPrompt()` throws on a missing value *and* an unused one; single-pass (user text cannot expand placeholders); normalised BOM/CRLF on read. **tsc does not copy `.md`**: `scripts/copy-prompts.js` does. After a loader change, compare request bodies byte for byte.
21. **`npx vue-tsc --noEmit` in `frontend/` checks nothing** (root tsconfig has `"files": []`). Use `-p tsconfig.app.json` (and `-p tsconfig.node.json`).
22. **Garmin's `virtual_ride` is cycling** and must be matched explicitly.
23. **`trySessionAuth()` is single-flight** (`authInFlight`), or two refreshes race with a rotating refresh token. Logout and login bump `authEpoch`, so a check that started before them writes nothing. The token is refreshed only with the client id that issued it (`client_id` in the stored token; older tokens try the Android ids).
26. **The garmin-connect library's 401 interceptor is replaced** (`replaceResponseInterceptor()` in `garmin.service.ts`). Its own refresh used our placeholder OAuth1 token, always failed, and left a module-global `isRefreshing` set: every later 401 hung forever (also after a new login), and a 401 without a token resolved to `undefined`, so a feedback PUT "succeeded". Errors keep the library's `ERROR: (status), ...` message (the 404 check relies on it); a 401 clears `authCache`.
24. **Route planner Garmin/Komoot APIs are undocumented**: every call stays behind a fallback or a clear error.
17b. **Unit tests** (`npm run test:unit`, `backend/src/test/unit/*.test.ts`, node:test through tsx): plan rules, goal phases, prompt loader, utils, and the **mirrors** (`ride-metrics.ts` vs `trainingLoad.ts`, `goal-event.ts` vs `utils/goalEvent.ts`) run side by side. They use `tsconfig.test.json` (`@/` → `frontend/src`); the main `tsconfig.json` excludes `src/test/unit`, so the build never sees frontend files. Only pure modules: nothing that opens the database.
25. **`better-sqlite3` is built for one runtime at a time**: `npm rebuild better-sqlite3` in `backend/` for dev/test/tsx, `npm run electron:rebuild` for Electron.
