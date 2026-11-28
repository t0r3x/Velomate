# Velomate — Project Reference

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
```

In dev, backend and frontend run as separate processes (frontend on :5173 proxies API calls to :2012). In a build (Docker, Node-only, or packaged Electron), Express serves the compiled Vue app directly:
```typescript
app.use(express.static(path.join(__dirname, '../../frontend/dist')));
```
Backend port: `process.env.PORT || 2012` (not 3001 — legacy).

---

## Directory layout

```
velomate/
├── electron-main.js              ← Electron main process entry (see "Electron desktop shell" below)
├── electron/preload.js           ← contextBridge: window controls + update IPC → window.electronAPI
├── electron-builder.yml          ← packaging + GitHub Releases publish/update-feed config
├── backend/
│   ├── src/
│   │   ├── server.ts                  ← Express app + all API routes + runGeminiAutoCheck()
│   │   ├── route-planner.router.ts    ← the route planner's own Express router (/api/routes*), mounted by server.ts
│   │   ├── types.ts                   ← UserHRProfile, HeartRateZone
│   │   ├── logger.ts                  ← Winston + daily rotation (LOG_DIR / LOG_LEVEL)
│   │   ├── utils.ts                   ← localDate(), APP_NAME
│   │   ├── prompts/                   ← ALL prompt text as .md files (shared/, plan/, free/, routes/) + loader.ts
│   │   └── services/
│   │       ├── database.service.ts    ← SQLite CRUD (better-sqlite3, sync) + PlanEntry/WorkoutStep types
│   │       ├── gemini.service.ts      ← Gemini API, prompt building, auto-skip detection, parseZones()
│   │       ├── activity.service.ts    ← Garmin activity fetch + Garmin data mapping
│   │       ├── garmin.service.ts      ← OAuth2/session management
│   │       ├── sso.service.ts         ← Garmin SSO login flow + MFA
│   │       ├── profile.service.ts     ← HR profile calc + config.json fallback
│   │       ├── power.service.ts       ← FTP (settings-backed), best 20-min power, IF, Garmin FTP lookup
│   │       ├── workout.service.ts     ← Garmin workout upload + schedule
│   │       ├── route.service.ts       ← route planner: candidates, loop fitting, Garmin/Komoot cross-reference,
│   │       │                              detours, out-and-back check, highlight count, naming, GPX
│   │       ├── komoot.service.ts      ← Komoot Highlights, Komoot routing with surface, Photon place search
│   │       ├── garmin-routes.service.ts ← Garmin popularity routing, unpaved sections, round-trip loops, ride tracks, saving a course
│   │       └── ridden.service.ts      ← adventure mode: tracks of past rides and the "ridden before" grid
│   ├── scripts/copy-prompts.js        ← build step: src/prompts/**/*.md → dist/prompts (tsc copies no .md)
│   └── config.json                    ← HR profile fallback (legacy, still read/written for backward compat)
└── frontend/
    ├── src/
    │   ├── main.ts                    ← createApp + Pinia + router
    │   ├── App.vue                    ← TitleBar, UpdateBanner, <router-view/>, global dialogs/toasts
    │   ├── types.ts                   ← frontend-side types (mirrors backend + API response shapes)
    │   ├── router/                    ← 3 routes + beforeEach auth/setup guard (replaces old setView())
    │   ├── stores/                    ← Pinia: auth, settings, profile, activities, recommendation
    │   ├── views/                     ← SetupView, ProfileSetupView, DashboardView
    │   ├── components/                ← layout/, activities/, profile/, recommendation/, trend/, ui/
    │   ├── utils/trainingLoad.ts      ← ride load (zone TRIMP), fitness/fatigue/form, weekly zone minutes
    │   ├── views/RoutePlannerView.vue, components/routes/, stores/routes.store.ts, assets/routes.css
    │   │                               ← the route planner, lazy-loaded (see "Route planner")
    │   ├── composables/                ← useTimeAgo, useUpdater, useToast, useConfirm, useZones, dialogs
    │   └── utils/electron.ts          ← isElectron(), electronAPI() wrapper
    └── dist/                          ← vite build output, served by Express in prod/packaged builds
```

SQLite DB location (not `backend/data/` by default anymore — see gotcha #1):
- Dev / Docker: `VELOMATE_DB_PATH` env var if set, else `backend/data/velomate.db`
- Packaged Electron: OS user-data dir (`%APPDATA%\velomate\` on Windows, `~/.velomate` elsewhere)

---

## Database schema (better-sqlite3, synchronous, WAL mode)

Zone data is stored as **flat min/max or seconds columns**, not JSON blobs (a prior schema used JSON columns; a one-time startup migration drops and recreates the affected tables if it detects the old shape).

```sql
activities    -- Garmin cycling activities (upsert by activityId)
  activityId TEXT PK, name, type, startTime, distanceKm REAL, durationMinutes INTEGER,
  averageHr, maxHr, averagePower, maxPower INTEGER,
  normPower, max20MinPower INTEGER,                    -- power-meter rides only, NULL otherwise (see "Power meter")
  z1Sec, z2Sec, z3Sec, z4Sec, z5Sec INTEGER,          -- seconds per zone, nullable
  perceivedExertion INTEGER, feelingAfterExercise INTEGER,  -- 0-100 Garmin scale, filled in separately
  fetchedAt TEXT

analysis      -- id=1 singleton: computed stats over last 90 days
  id=1, totalCyclingRides, maxRecordedHr, estimatedMaxHr, estimatedLthr, averageRideDurationMinutes,
  z1min/z1max .. z5min/z5max INTEGER, updatedAt

profile       -- id=1 singleton: user HR profile
  id=1, maxHr, lthr,
  z1min/z1max .. z5min/z5max INTEGER, hasCustomOverrides INTEGER, lastUpdated

settings      -- key/value store (generic — see "Settings stored in DB" below for the full key list)
  key TEXT PK, value TEXT

daily_checkin -- how the athlete feels on a day, with or without a ride (see "Daily check-in")
  date TEXT PK (YYYY-MM-DD local), feeling INTEGER (1-5), note TEXT, createdAt, updatedAt

free_suggestion -- free training mode: one dateless "next workout" per row (see below)
  id INTEGER PK AUTOINCREMENT, workoutType, reason, priority, coachNote TEXT,
  structure TEXT (JSON WorkoutStructure | null), loadAssessment TEXT (JSON),
  status TEXT ('open'|'synced'|'completed'|'dismissed'|'superseded'),
  generatedAt, syncedAt, syncedForDate, completedDate, completedActivityId TEXT,
  executionScore INTEGER, executionNote TEXT

planned_route -- route planner: one generated or saved route per row (see "Route planner")
  id INTEGER PK AUTOINCREMENT, name, description, type ('road'|'gravel'|'mtb'),
  status ('suggested'|'saved'), source ('ai'|'garmin'|'highlights'), router ('garmin'|'komoot'|'mixed'),
  garminShare REAL (0..1 of the line's length drawn by Garmin),
  newShare REAL (0..1 of the line never ridden before, NULL when no ridden tracks are known),
  targetKm, distanceKm REAL, elevationUp, elevationDown, durationMin INTEGER, durationSource,
  startLat, startLng REAL, startLabel,
  geometry TEXT (JSON [[lat, lng, alt], ...], thinned to 4 m),
  highlights TEXT (JSON RouteHighlight[]), surfaces TEXT (JSON shares | null),
  highlightCount INTEGER, highlightsPer10Km REAL,
  generatedAt, savedAt, garminCourseId, garminSyncedAt TEXT,
  waypoints TEXT (JSON [[lat, lng], ...]: the via points the line hangs on, the handles when editing)

activity_track -- route planner, adventure mode: where a recorded ride went (see "Route planner")
  activityId TEXT PK, geometry TEXT (JSON [[lat, lng], ...] thinned to 40 m; '[]' = no GPS), fetchedAt

recommendation -- id=1 singleton: current AI training plan
  id=1, workoutType, reason, priority TEXT,
  weeklyPlan TEXT (JSON PlanEntry[14], entries carry executionScore/executionNote),
  nextWeekOverview TEXT (legacy, unused — see below), nextWeekFocus TEXT,
  changeNote TEXT, changedEntries TEXT (JSON PlanChange[]),  -- see "Showing its working"
  loadAssessment TEXT (JSON), generatedAt TEXT
```

**The `devices` table is gone** — it was dead code (no reads/writes, no route) and was dropped along with `GET/POST /api/devices*`.

**`nextWeekOverview` is legacy/unused** — the forward `weeklyPlan` window is 14 real days (previously 7, with a separate AI-guessed `nextWeekOverview` summary `{summary, sessions[], emphasis}` standing in for the second week). Now that the second week is real planned data, that guess was redundant and was removed from the prompt/schema and the frontend. The DB column still exists so old rows keep parsing, but `upsertRecommendation()` always writes `NULL` to it — don't resurrect it.

**`nextWeekFocus` (TEXT, nullable) replaces the "why" part of the old `nextWeekOverview`** — a 1-2 sentence AI-written rationale for the training theme of the second week (`weeklyPlan[7..13]`) as a whole, e.g. "Introduce structured Tempo intervals to build fatigue resistance while keeping overall volume low." Unlike the old `nextWeekOverview`, this isn't a forward guess — it's generated in the same call as the real days it describes, so it explains decisions already made rather than speculating. Added via an idempotent `ALTER TABLE ... ADD COLUMN` migration (`hasColumn()` check in `database.service.ts`) since existing `recommendation` rows must be preserved, unlike the disposable zone/`devices` migrations above.

`perceivedExertion`/`feelingAfterExercise` are populated by a separate per-activity detail fetch and are **excluded from the bulk-upsert `ON CONFLICT` clause** so a routine activity-list sync never clobbers them.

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
  executionNote?: string | null;    // 1-sentence AI explanation of the score
}

interface WorkoutStep {
  stepType: 'WarmUp' | 'Run' | 'Recovery' | 'Cooldown';
  durationSec: number;
  zone: 'z1' | 'z2' | 'z3' | 'z4' | 'z5';
  label: string;
}
```

Note: `frontend/src/types.ts`'s `PlanEntryStatus` additionally declares `'completed-partial' | 'completed-mismatch'`, which the backend type doesn't — a minor pre-existing type drift, not currently exercised (backend only ever writes the 4 statuses above).

---

## Execution scoring (AI-driven, not rule-based)

There is **no `classifyExecution()` function** — that rule-based Sprint/Threshold/LongRide thresholding was removed. Completion is now determined in two separate steps:

1. **Binary match** (`classifyCompletedEntries()` in `gemini.service.ts`): any planned **non-Rest** entry with a Garmin activity on that date → `'completed'`. Tie-break: an activity named "Velomate" wins, else the longest ride of the day (`bestRidePerDate()`, which the compliance block uses too, so the AI scores the ride that completed the entry; it once took the longest ride instead and scored a commute against the Threshold session). **Rest is excluded deliberately** — riding on a rest day does not complete it, and marking it so would hand the AI a `Rest → NEEDS SCORING` line the rubric has no band for. A past Rest day therefore stays `'planned'` forever, which is what the rolling-history logic below already assumes; the ride itself still reaches the model via `RECENT ACTIVITIES`.
2. **Quality scoring**: delegated entirely to the AI. `executionScore` (0-100) and `executionNote` come back from the *same* Gemini call that regenerates the weekly plan, using a rubric embedded in the prompt (90-100 textbook / 75-89 good / 60-74 partial / 40-59 poor / 0-39 mismatch), based on zone data + RPE + feeling.

`parseZones()` in `gemini.service.ts` guards malformed zone arrays before they're formatted into the prompt:
```ts
const parseZones = (raw: any): number[] | null => Array.isArray(raw) && raw.length >= 5 ? raw : null;
```

---

## AI / Gemini integration

### Key invariant
The **first plan** is ONLY generated when the user explicitly clicks **"Generate my first plan"** on the `no-plan` recommendation state.

### Auto-check (`runGeminiAutoCheck()` in `server.ts`, not in `gemini.service.ts`)
Runs once at startup, then `setInterval(..., 60 * 60 * 1000)` (hourly):
1. No API key, or training paused → skip
2. Sync activities, detect auto-skips (`detectAutoSkippedEntries()`, excludes dates inside a pause: the current one via `paused_since`, finished ones via `pause_windows`, which resume records because it clears `paused_since`) → regenerate if any found. Also detects newly-completed rides (a `planned` entry that flipped to `completed` during this sync, same logic as `/api/activities/refresh`) and regenerates for that too — but only when `instant_score_on_new_activity` is enabled (default on)
3. No plan yet → stop (the first plan is the athlete's click)
4. Auto-pause training after `inactivityPauseDays` (default 14, user-configurable) consecutive days with no completed workout. **After** step 3, in both modes: it used to run first and paused athletes who had nothing to pause

**Steps 2 (auto-skips) and 4 (auto-pause) only run after a Garmin sync that succeeded** (`syncActivitiesFromGarmin()` returns `true`). Both conclude something from the *absence* of rides, and with Garmin unreachable (an expired session, no network) absence means "could not look". On a real install with a session that had expired weeks earlier, one launch marked seven October days auto-skipped, re-planned around "multiple auto-skips" and then paused training for 38 days of "inactivity" the app had simply not been able to see. For the same reason `classifyCompletedEntries()` completes an **`auto-skipped`** day too when a ride for it turns up later: the auto-skip was an inference, the ride is evidence. An explicit `skipped` is the athlete's own word and is left alone.
5. Otherwise regenerate only if plan is >23h stale
6. On Gemini 429 → stamp `gemini_last_generated` to back off for 23h

The first plan is never created here — only steps 2-4 ever fire, and they all require an existing plan.

### Instant execution scoring (`instant_score_on_new_activity` setting)
`executionScore`/`executionNote` are only produced by a full `generateRecommendation()` call (there's no standalone scoring function — see "Execution scoring" above). Both activity-sync paths — the manual `POST /api/activities/refresh` and the hourly `runGeminiAutoCheck()` — detect newly-completed rides (a `planned` entry that just flipped to `completed`) and, when `instant_score_on_new_activity` is enabled (default **on**), immediately trigger a regen so the score shows up right away instead of waiting for the next 23h-staleness regen. Turning it off saves AI calls at the cost of a delayed score.

### `generateRecommendation(previousPlan?, pauseContext?, pinnedTodayType?)`
- Retries with a shrinking activity window (`ACTIVITY_WINDOWS = [21, 14, 10]` days) if Gemini's response is truncated (`finishReason === 'MAX_TOKENS'`)
- POSTs to `https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent` through `callGeminiWithFallback()` → `callGemini()` (shared by both modes; the fallback chain is under "AI model selection"): up to 4 attempts on 429 (honours Retry-After) and on 500/503/504 (3s, 6s, 12s). 503 "model overloaded" is routine for a newly released model and used to fail the generation outright, since only 429 was retried. Other statuses throw immediately — a 400/403/404 fails identically every time. Each attempt has a **7-minute axios timeout** (`GEMINI_TIMEOUT_MS`), not retried. Without one, a request Google held open never settled, the single-flight promise never released, and the UI sat on "being updated" until restart. It is generous on purpose: a real gemini-3.8-flash plan call under load took 322s to answer; gemini-3.5-flash-lite took 2-5s for the same prompt
- `responseMimeType: "application/json"`, joins all parts: `parts.map(p => p.text ?? '').join('')` — avoids truncation
- `temperature: 0.2`. Deliberately low: the prompt asks for plan stability in prose, and a higher setting sampled against the very thing it was asking for.
- `thinkingConfig` comes from `thinkingConfigFor(model)`: `{ thinkingLevel: 'low' }` for non-lite Gemini 3+ (Gemini 4 Hydrogen included: its default is `high`, it refuses `minimal`, and it ignores `temperature`), nothing otherwise. Gemini 3 Flash's default high dynamic thinking cost 20-30s per plan (flash-lite: 2-5s for the same prompt), and thinking tokens count against `maxOutputTokens`. Lite models already default lower, and 2.x/Gemma reject `thinkingLevel`, so they get the API default. `logUsage()` logs duration plus prompt/cached/thoughts/output tokens per call; check it before changing the level.
- **Single-flight**: `generateRecommendation()` is a thin wrapper around `_generatePlan()` guarded by a module-level `planGenerationInFlight` promise — a second concurrent caller joins the run already in progress instead of starting its own. Six paths can trigger a generation and most fire without awaiting (an ordinary app launch triggers two), so without this, two Gemini calls would race to write `recommendation.id=1`. `generateFreeSuggestion()` has the same guard (`freeGenerationInFlight`); `isGenerationInFlight()` exposes both to the API.
  **Joining is wrong for a caller that just changed something** (a check-in, rating, skip, move, resume, dismiss or explicit free refresh): the running call's prompt predates the change, so its answer ignored a check-in saved during an Accurate call of several minutes. Those callers pass `{ afterChange: true }` and get **one** follow-up run after the current one, built from the plan as it is then; several changes share it (`planFollowUp` / `freeFollowUp`). Automatic triggers keep joining, so a launch costs no extra call. `isGenerationInFlight()` counts a queued follow-up as in flight.
- Only `weeklyPlan[0..6]` get a `structure` (`STRUCTURED_WINDOW_DAYS`); days 7-13 are a typed outline with `structure: null`. Only the first week is ever synced to Garmin (`syncAndScheduleWorkouts` covers today..today+6) and the plan regenerates daily, so a second-week day always gets its structure before it can be ridden. Generating them up front was roughly half the output tokens, thrown away — and the main cause of the `MAX_TOKENS` truncation the `ACTIVITY_WINDOWS` ladder exists to retry around. Don't "restore" it.
- Validates: `weeklyPlan` is exactly 14 entries (`PLAN_WINDOW_DAYS`) and **every** day has a valid type (spelling variants like "VO2 Max" are normalised by `normalizeWorkoutType()`; anything else fails the generation and keeps the previous plan). `today.type` is only a cross-check — `weeklyPlan[0]` is authoritative. Dates are **set from the calendar** (`weeklyPlan[i]` = today + i), never trusted from the model. A pinned (rescheduled) today is **enforced** in code if the model ignores it, with its structure dropped so sync uses the built-in one for the pinned type. Priority outside high/medium/low becomes medium.
- Merges statuses/scores from the plan **as stored at write time** (`getStoredRecommendation()` re-read inside `_attemptGeneration`), not from the `previousPlan` argument — that argument is only the prompt's view of the world. The Gemini round trip takes many seconds, and a skip, reschedule or completion committed during it would otherwise be clobbered by the opening snapshot. **Types follow the same rule:** a day that is no longer `planned` keeps its stored type (a skipped Threshold re-planned as Rest erased the skip from the coach's history), and so does a day whose live type differs from what the prompt showed, i.e. the athlete moved it during the call (otherwise the reschedule was undone); such a day gets no model structure, sync uses the built-in one. Never re-scores an already-scored entry; keeps a rolling 14-day window of ALL past entries (any status — completed, skipped, auto-skipped, or still-planned Rest days) prepended to the new 14-day window. This must NOT be filtered to `status === 'completed'` only — Rest days never reach 'completed' (no Garmin activity to match), so that filter would silently drop every past Rest day, which is invisible with a rolling "today onwards" display but breaks a fixed calendar-week display that renders days before today.
- Every structure goes through `sanitizeStructure()` (`workout.service.ts`), and only planned, non-Rest days inside the structured window keep one. It exists because real stored AI output contained cool-downs with `durationSec: null` and `0` — dead steps that went to the watch as-is. It: coerces stepType/zone/label/duration; drops work steps under 20s; raises a warm-up/cool-down to ≥5 min and a recovery to 3 min when missing or too short (they were meant to exist — dropping a recovery would glue two intervals together); merges a Recovery straight into the Cooldown (the old "N × [work → recovery]" guideline produced that after every last interval); merges adjacent easy steps, and adjacent work steps only on a LongRide; adds a warm-up/cool-down to an interval session missing one; returns null when no work step is left. It recomputes `totalMinutes` (corrects AI rounding). Sync runs it too, so plans stored before it existed are cleaned on the way to Garmin.
- Always returns `getStoredRecommendation()` (i.e., what was just saved to DB)

### Showing its working: `changeNote` + `changedEntries`

A plan that rearranges itself in response to a check-in is only trustworthy if the athlete can see what
moved and why. Without that, daily adaptation — the entire point of the app — reads as the thing being
erratic. So every regeneration records both.

- **`changedEntries` is computed, never asked of the model.** `diffPlans(statusSource, weeklyPlan)`
  compares the new forward window against the plan as the athlete last saw it. Three exclusions, all
  load-bearing: days **before today** (cannot be acted on), days whose previous status was not
  `'planned'` (a `planned → completed` flip is something the athlete did, not a change of plan), and
  days whose type is unchanged.
- **`changeNote` is the model's reason**, and the only part it supplies. It sits **after `weeklyPlan`**
  in the output key order — it describes a plan already written, so it can only be honest once that
  plan exists. The prompt tells the model the athlete sees the exact list of changed days next to it,
  so an invented change is visible as a lie.
- **The EXISTING SCHEDULED WORKOUTS block includes today**, because `diffPlans` does. It used to start at tomorrow: in a real call the model turned today's LongRide into Rest and wrote "I kept every scheduled day" — true of the list it was shown, a contradiction on the athlete's screen. A pinned today is the exception: it gets its own MANDATORY line instead.
- `PlanChanges.vue` renders the computed list first and the note underneath (as the "Why" callout),
  for the same reason. It is a **dialog opened from a header button** in `AiPlanCard.vue` (⇄ icon, no
  count badge — the count is in the tooltip and the dialog), not an inline block: inline it sat between
  This Week and Next Week and broke up the plan. The button only exists when there are changes or a
  note — never on a first plan, where there is no previous version to differ from.

### Prompt structure: static `systemInstruction` + dynamic athlete turn

Each mode has **two halves**, and which half a piece of text belongs in is a real decision, not formatting:

- `PLAN_SYSTEM_INSTRUCTION` / `FREE_SYSTEM_INSTRUCTION` — module constants, byte-identical on every call: role, `ACTIVITY_DATA_NOTES`, `WORKOUT_TYPE_GUIDELINES`, `CALIBRATION_GUIDELINES`, `SCORING_RUBRIC`, the output schema and the STRICT RULES. Sent as `systemInstruction`, where Gemini adheres to them more reliably than to the same text buried in a long user turn, and where — being identical every time — they form a cacheable prefix. About 20k characters (plan) / 18.5k (free).
- `buildPrompt()` / `buildFreePrompt()` — only this athlete, today.

**The text of both halves lives in `backend/src/prompts/`, not in `gemini.service.ts`** (see gotcha 26). `plan/system.md` and `free/system.md` are the system instructions, with the shared blocks pulled in as `{{ACTIVITY_DATA_NOTES}}` etc. from `shared/`; `plan/athlete.md` and `free/athlete.md` are the per-call skeletons. The service only computes values: the constant names above still exist there, now as `loadPrompt()`/`renderPrompt()` results. Data rows (ride lines, TRAINING LOAD figures, check-in rows, compliance and suggestion-history lines) are still formatted in code, because they are mostly computation; anything that *instructs* the model is a file.

**Never move a static block into the per-call turn to interpolate one value into it.** That forfeits both the adherence and the caching for the sake of a detail that belongs in the athlete data. Cross-references in the static half must name the block they point at ("in the PREVIOUS PLAN COMPLIANCE block"), never "above" — the two halves are separate messages.

**Output key order is load-bearing**, not cosmetic: `executionScores` → `loadAssessment` → `today` → `weeklyPlan` → `nextWeekFocus`. Generation is autoregressive, so later fields are conditioned on earlier ones. `loadAssessment` used to come *last*, which meant the model wrote fourteen days of plan and only then stated the fatigue judgement supposedly driving it — a rationalisation after the fact. Scores (evidence) → assessment (judgement) → plan (consequence) is the order the STRICT RULES now spell out as mandatory. Parsing is by key and unaffected; this is purely about what the model conditions on.

### `buildPrompt()` assembles
today's date/day-of-week, athlete preferences (preferred long-ride days, free-text goals), pause context, `buildPreviousAssessmentBlock()`, previous-plan compliance (completed/skipped/auto-skipped with RPE/feeling), pinned-today block, existing scheduled workouts, HR profile/zones, 90-day analysis, `buildTrainingLoadBlock()`, and the last-21-day (or reduced) ride table. The guidelines, rubric, schema and rules are **not** here — they are in the system instruction.

Two blocks exist specifically because the model was previously being asked to derive them itself:

- **`buildTrainingLoadBlock()`** — weekly volume for four rolling 7-day blocks, Z3+ minutes, days since the last hard effort (≥10 min in Z4/Z5), consecutive training days, most recent rideless day. Summing zone minutes across weeks and doing date arithmetic over a ride list are things LLMs get wrong silently, and the answers drive every downstream decision. Two accuracy details that are easy to regress: the rideless-day scan starts at **yesterday** (today is not over, so its lack of a ride proves nothing), and the weekly average covers only the blocks the stored history actually reaches — averaging one real week against three empty ones would report a fraction of the athlete's true load as fact.
- **`buildPreviousAssessmentBlock()`** — the stored `loadAssessment` from the plan being revised. PLAN STABILITY condition (d) ("your loadAssessment differs from PREVIOUS ASSESSMENT") is unevaluable without it; before this block existed, the rule asked the model to compare against something it had never been shown.

Rides are rendered by `formatActivityLines()` as one line per ride (`date | duration | avgHR | distance | zone minutes | rating`), not `JSON.stringify(..., null, 2)` — the column order is documented in `ACTIVITY_DATA_NOTES`, so the two must change together.

### AI model selection

The model is **user-supplied free text**, not a fixed dropdown — that list went stale every time Google
shipped a model. `SettingsPanel.vue` presents it as **three cards** (`MODEL_CHOICES`, a `role="radiogroup"`),
because the athlete should choose a trade-off consciously, not pick an ID: **Accurate** (`gemini-4-hydrogen`, Google's successor to 3.8 Flash since Nov 2026,
recommended — reasons most carefully, slower), **Super fast** (`gemini-3.5-flash-lite` — a plan in seconds,
follows the rules more loosely; sanitizeStructure still checks every workout) and **Custom**, whose ID field
sits inside its own card and is disabled until that card is chosen. Cards are divs with `role="radio"`, not
buttons — an input inside a button is invalid. No speed or quota figures on the cards (the athlete asked for
them to go), and no "watch" wording anywhere: Velomate syncs to Garmin, which is not only watches. Pro-tier
and brand-new models get in through Custom. A stored value that is not a preset reopens the form **in custom mode with
that value**, so removing a preset in a later version never silently resets someone's choice.

Three helpers in `gemini.service.ts` own this:
- `normalizeModelId(raw)` — trims, strips the `models/` prefix (Google's docs and ListModels show it, so
  people paste it verbatim), lowercases.
- `isValidModelId(id)` — `/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/`. Lowercase alphanumeric segments joined by dots
  or hyphens, which is the shape of every Gemini/Gemma ID. Deliberately a **format** check, not an
  allowlist: a model released after this build must still be enterable.
- `getGeminiModel()` — the single read path, falling back to `DEFAULT_GEMINI_MODEL` when the stored value
  is missing or no longer valid. Never read `getSetting('gemini_model')` directly.

**Automatic fallback** (`gemini_model_fallback`, a switch under the cards, **on unless explicitly `'0'`**, i.e. opt-out).
`getModelChain()` turns the selection into the models to try: custom → Accurate → Super fast, Accurate →
Super fast, Super fast → nothing (the chain never goes back *up*). `callGeminiWithFallback()` wraps
`callGemini()`: any failure (error status after the normal retries, a timeout, a 429) hands the same request
to the next model, with `thinkingConfig` rebuilt for it. A model that has a fallback behind it gets
`FALLBACK_AFTER_MS` (90s) **including retries**: each attempt's timeout is what is left of that, and a
retry whose wait would cross it is skipped, which is what makes a 429 with a long Retry-After fall back
at once. The last model in the chain keeps the full `GEMINI_TIMEOUT_MS`. Why 90s: the Oct-Nov 2026 logs
show 3.8-flash (Accurate until Hydrogen) taking 100-350s on most days while flash-lite answered the identical prompt in 2-5s, and
a free-tier quota is per model, so one model can be exhausted while the next still answers. The chain is
shortened in place once a model fails, so the MAX_TOKENS window retries in the same generation do not
wait on it again. The switch's description in `SettingsPanel.vue` mirrors the chain for the selected card.

`POST /api/settings/gemini-model` validates server-side too, and that is **not** duplicate work: the model
is interpolated into the Gemini request path (`/v1beta/models/{model}:generateContent`), so a value
containing `/`, `?` or `..` would rewrite the endpoint rather than name a model. `SettingsPanel.vue`
mirrors the same two functions purely to give an actionable message before the request goes out.

### Settings stored in DB
| Key | Description |
|-----|-------------|
| `gemini_api_key` | Raw API key |
| `gemini_model` | e.g. `gemini-4-hydrogen` (default; `gemini-3.8-flash` before Nov 2026, which now reopens as Custom). Free-text: the settings form offers two presets plus a "Custom model ID…" field, so a Pro-tier or newly released model can be used without an app update. Always stored normalized — see "AI model selection" |
| `gemini_model_fallback` | `'0'` disables the automatic model fallback (default on, i.e. unset or `'1'`). See "AI model selection" |
| `gemini_last_generated` | ISO timestamp; `'0'` = never/force regen |
| `preferred_long_ride_days` | Comma-separated day names, e.g. `Saturday,Sunday` |
| `preferred_long_ride_day` | Legacy singular key (read as fallback) |
| `inactivity_pause_days` | Consecutive no-activity days before auto-pause (default 14) |
| `user_goals` | Free-text training goals, max 500 chars |
| `training_paused` | `'1'` while paused |
| `paused_since` / `pause_reason` | Set on pause, read on resume |
| `last_plan_activity_date` | Used by auto-pause inactivity detection |
| `setup_complete` | `'1'` when user confirmed HR profile |
| `instant_score_on_new_activity` | `'0'` disables instant regen-on-newly-completed-ride (default on, i.e. unset or `'1'`). Governs the **automatic** paths only — `/api/activities/refresh` and the auto-checks. Never gate explicit athlete input on it; see `triggerAdaptiveRegen()` |
| `free_training_mode` | `'1'` replaces the 14-day plan with a single dateless suggestion (see "Free training mode") |
| `gemini_last_model` | The model that actually answered the last generation, written by `callGeminiWithFallback()`. Differs from `gemini_model` after a fallback; the header shows it |
| `trend_hidden` | JSON `{ lines, zones, rows }`: what is switched off on the Trend chart. Re-validated on read and write (`sanitizeTrendHidden()` in `server.ts`), so an unknown series can never reach the UI |
| `trend_collapsed` | `'1'` folds the dashboard's Trend card to its header row (see "Trend card") |
| `trend_view` | JSON `{ range: '3m'\|'6m'\|'1y'\|'custom', from, to, table }`: how the Trend card was last viewed. `from`/`to` (YYYY-MM-DD) only matter for `custom`; `to: null` means "up to today" and is what a range ending on the last day is stored as, or it froze on the day it was set and the chart stopped there from the next day on. Re-validated on write (`sanitizeTrendView()`: unknown range → 6m, bad dates dropped, reversed dates swapped) |
| `pause_windows` | JSON `[{ from, to }]`, the last 5 finished pauses as local dates (`to` = resume day, exclusive). Written by resume; read by the auto-skip check |
| `ftp_watts` / `ftp_source` | FTP in use and where it came from: `'garmin'` (follows Garmin on every sync) or `'manual'`. Absent = not set. See "Power meter" |
| `garmin_ftp` | The FTP Garmin last reported, kept even when the athlete overrode it, so the form can offer it |
| `birth_date` / `birth_date_source` / `garmin_birth_date` | The athlete's age, stored as a birth date (`age.service.ts`). Same pattern as FTP: follows Garmin's `userData.birthDate` (`'garmin'`) until the athlete types an age (`'manual'`, stored as 1 Jan of this year − age); an empty field or Garmin's own age follows Garmin again. Prompt: an `ATHLETE: N years old` line (empty when unknown) and the AGE bullet in `calibration.md`: from ~50 two days without Threshold/VO2Max/Sprint between such sessions, never fewer quality sessions, never zones or readiness |
| `route_prefs` | Route planner: JSON `{ home, last, form }`. `home` is the start the planner opens at, `last` the last request (start, distance, type, count, adventure), `form` the form's choices as last left (type, distance, count, adventure), saved as they change (`POST /api/routes/form`, debounced) so the planner opens the way it was left; 5 AI routes until the athlete chooses. Re-validated on read (`getRoutePrefs()`) |

---

## API endpoints

```
GET    /api/status                          ← Garmin session check → { loggedIn }
POST   /api/logout                          ← invalidate session
POST   /api/login                           ← { username, password } → { success } or { mfaRequired }
POST   /api/mfa                             ← { code } → { success }

GET    /api/dashboard                       ← { activities, analysis, profile } from DB (no Garmin call)
GET    /api/profile                         ← { maxHr, lthr, zones, ... } (opportunistically enriches maxHr from Garmin if not customized)
POST   /api/profile                         ← { maxHr, lthr, zones, ftp? } → saves to DB and config.json (backward compat).
                                               ftp: number (50-600) sets it, null clears it, absent leaves it alone.
                                               age: integer (10-100), same rule (see birth_date settings).
                                               Every profile response carries the power fields (ftp, ftpSource,
                                               garminFtp, best20Power, best20Date, estimatedFtp)

GET    /api/activities                      ← same as dashboard
POST   /api/activities/refresh              ← fetch from Garmin, upsert DB, re-run analysis → { …, newCount }
                                               → also classifies completed plan entries (non-blocking)
                                               → triggers instant AI regen on newly-completed rides
                                                 (non-blocking, gated by instant_score_on_new_activity)

GET    /api/checkin                         ← { today: DailyCheckin | null, history[] } (last 10 rows)
GET    /api/checkins?from=YYYY-MM-DD        ← { checkins[] } every check-in since a date, for the Trend card
DELETE /api/checkin                         ← clears today's answer (back to never-answered) and
                                               re-plans without it; no-op when there was none
POST   /api/checkin                         ← { feeling: 1-5, note? } → upserts today, triggers
                                               an AI re-evaluation

POST   /api/activities/:activityId/feedback ← { rpe?: 1-10, feeling?: 1-5 } → writes to Garmin FIRST,
                                               then the local row; triggers an AI re-evaluation
                                               (gated by instant_score_on_new_activity)

POST   /api/sync-workouts                   ← { scheduleDate } → upload to Garmin + schedule Threshold

GET    /api/settings/gemini-key             ← { hasKey, maskedKey, setupComplete,
                                                preferredLongRideDays, geminiModel, geminiModelFallback, geminiLastModel,
                                                inactivityPauseDays,
                                                instantScoreOnNewActivity, freeTrainingMode }
POST   /api/settings/gemini-key             ← { apiKey } → forces regen on next check
DELETE /api/settings/gemini-key             ← removes the API key
POST   /api/settings/gemini-model           ← { model } → normalized + format-validated, 400 on a bad ID
POST   /api/settings/gemini-model-fallback  ← { enabled: boolean } → automatic model fallback (opt-out)
POST   /api/settings/trend-collapsed        ← { collapsed: boolean } → Trend card folded or open
POST   /api/settings/trend-view             ← { range, from, to, table } → Trend range and chart/table (sanitized)
POST   /api/settings/trend-hidden           ← { lines[], zones[], rows[] } → what the Trend chart hides (sanitized)
POST   /api/settings/preferred-long-ride-days  ← { days: string[] }
POST   /api/settings/inactivity-pause-days  ← { days: number } (1-365)
POST   /api/settings/instant-score-on-new-activity  ← { enabled: boolean }
POST   /api/settings/free-training-mode     ← { enabled: boolean } (also resets gemini_last_generated)
GET    /api/settings/training-goals         ← { goals }
POST   /api/settings/training-goals         ← { goals } (max 500 chars)
POST   /api/settings/setup-complete         ← marks setup as done

POST   /api/training/pause                  ← { reason } → pauses training
POST   /api/training/resume                 ← counts rides during pause, regenerates plan with pause context

GET    /api/recommendation                  ← stored plan, or { notConfigured } / { paused, ... } / { noData }
                                               → stale:true if generatedAt > 23h ago
                                               → regenerating:true while a generation is actually in flight
POST   /api/recommendation/refresh          ← syncs activities, then force-regenerates via Gemini
POST   /api/recommendation/skip-today       ← mark today 'skipped' → regenerate → return rec
POST   /api/recommendation/reschedule       ← { fromDate, toDate } → swap dates → regenerate

GET    /api/free-training                   ← free mode only (409 otherwise): stored suggestion + history
                                               → { notConfigured } / { paused, ... } / { noSuggestion }
                                               → else { suggestion, history[], stale, regenerating }
POST   /api/free-training/refresh           ← syncs activities, then generates the next suggestion
POST   /api/free-training/dismiss           ← mark current 'dismissed' → generate a replacement
POST   /api/free-training/sync              ← upload + schedule the suggestion on today's date

GET    /api/debug/raw-activity              ← debug-only: dumps raw Garmin activity/detail fields (RPE/feeling field discovery)
GET    /api/debug/garmin-power-data         ← debug-only: power/FTP keys from the newest power ride (summary + detail),
                                               user settings and the biometric FTP endpoint, next to what Velomate parsed
GET    /api/debug/garmin-hr-data            ← debug-only: dumps userData + an activity detail, scanned for zone/threshold/LTHR-related keys
                                               (discovering whether Garmin exposes a real LTHR/zone boundaries instead of Velomate's ×0.88 guess)

GET    /api/routes                          ← route planner: { suggestions[], saved[], prefs, progress, limits }
GET    /api/routes/progress                 ← { progress } of a running generation (step, done, total) or null
POST   /api/routes/generate                 ← { start: {lat,lng,label}, distanceKm (10-250), type, count (1-10), wishes?,
                                                 adventure? }
                                               → answers when the batch is stored: { suggestions[], prefs, notice }.
                                               409 while one is running, 422 when the area has too few highlights
POST   /api/routes/form                     ← { type, distanceKm, count, adventure } → remembered form choices
POST   /api/routes/home                     ← { home: {lat,lng,label} | null }
GET    /api/routes/places?q=&lat=&lng=      ← place search (Photon), nearest to lat/lng first
GET    /api/routes/place-name?lat=&lng=     ← a name for a point picked on the map
POST   /api/routes/:id/save                 ← keep a suggestion (status 'saved')
POST   /api/routes/:id/rework               ← { adjust: unpaved|paved|highlights|shorter|longer|custom, adventure?, wish? }
                                               → { route, summary, unchanged } (summary: what the AI made of a custom
                                               wish; unchanged: the wish was one it cannot act on, route left as is).
                                               A suggestion is replaced in place, a saved route stays and the new
                                               version joins the suggestions
POST   /api/routes/:id/reshape              ← saved routes: { from: {lat,lng}, to } (line grabbed) or { moveIndex, to }
                                               (via point moved) → { route, canUndo, canRedo, wasInGarmin }.
                                               409 while a generation or another change is running
POST   /api/routes/:id/reverse              ← saved routes: the route the other way round, as an edit (undoable)
                                               → { route, changedKm, canUndo, canRedo, wasInGarmin }
POST   /api/routes/:id/undo-edit|redo-edit  ← → { route, canUndo, canRedo }: steps through this session's reshapes (up to 50;
                                               dropped once the route is sent to Garmin or deleted)
GET    /api/routes/:id/nearby               ← { highlights[] } within 2.5 km of the route that it does not pass
DELETE /api/routes/:id                      ← remove a suggestion or a saved route (a Garmin course stays in Garmin)
GET    /api/routes/:id/gpx                  ← the route as a GPX download, highlights as waypoints
POST   /api/routes/:id/send-to-garmin       ← saves it as a private Garmin course; also marks it saved.
                                               A route that already has a course is not sent again
GET    /api/debug/garmin-routing?lat=&lng=&type=  ← debug-only: what Garmin's routing paths answer for this
                                               session and bike type (see "Route planner")

GET    *                                    ← SPA catch-all → serves Vue index.html (Vue Router history mode)
```

`GET/POST /api/devices*` and `GET /api/preview-workouts` from a previous version **no longer exist** — removed along with the dead `devices` table.

---

## Theming

Tokens are split in two. **Global** tokens never vary by theme: the radius scale, `--shadow-overlay`,
the font and the transitions. **Themeable** tokens are the surface ladder, `--surface-inset`, hairlines,
the `--raise-*` overlays, text, secondary surfaces, the accent, the zone ramp, the two trend-chart
lines (`--series-fitness`, `--series-fatigue`) and `--shadow-overlay` — 27 in all, and each theme
defines *exactly that set*.

- A theme is a `html[data-theme='name']` block. `slate` is bound to `:root` as well, so it is both the
  default and what renders before the stored preference has loaded. Shipping: `slate` (default),
  `light`, `midnight` (true black) and `mintberry`.
- **The light theme broke two earlier rules, both deliberately.** Zone colours used to be global on the
  grounds that they encode data; against white the dark ramp measures 2.54 / 2.43 / 2.15 / 3.76 for
  z2–z5, all under the 4.5 text needs, so the ramp is per-theme now. Hue identity and order are fixed —
  only lightness moves. And `--raise-*` exists because *slightly lighter than the background* is a
  dark-mode idiom: on light a raised surface is **darker**. 38 literal white-alpha overlays across nine
  files became those tokens. A new dark theme can copy them verbatim; a light one must invert them.
- **A surface colour never appears as a literal.** The warm theme once replaced navy literals with warm
  literals, which looked right in one theme and wrong in every other — the workout block stayed warm
  while the app went cool.
- **There is exactly one colour for "panel inside a card": `--surface-2`.** Ride rows, the workout
  block, the check-in strip, the rating editor, inputs, stat boxes, week cells — all of it. This had
  drifted into *six* mechanisms doing the same job (a hardcoded `rgba(0,0,0,0.2)`, a duplicate
  `--surface-inset` token, three different accent tints at 4/5/8%, and a hardcoded green). On dark they
  nearly converged; on light they fan out into visibly different greys and blues, which is how the
  drift was finally spotted. If a panel needs to *mean* something — advice, success, a warning — it
  gets a 2px left border in the relevant colour, never a tinted fill.
- **Scrims are the one place a literal belongs.** `.panel-overlay`, `.tp-backdrop`, `.confirm-overlay`
  stay `rgba(0,0,0,…)`: a backdrop is black in every theme, light included.
- **Hover is relative, not absolute.** Interaction states use `--raise`, so they stay distinct from
  whatever the resting surface is. Setting a hover to `--surface-2` when the base is already
  `--surface-2` makes it silently do nothing.
- **`mintberry` is the easter egg, now a real theme.** It used to be a `body.shablagoo-active` class —
  a parallel mechanism that duplicated what theming does. It is hidden from the picker until found:
  clicking "Mintberry Crunch Labs" in Preferences selects it, and selecting it is what sets
  `mintberry_unlocked`, so it stays listed afterwards and switching away does not re-hide it. The
  flag is discovery state, not access control — the API accepts the id either way.
- **Adding a theme is a data change**: copy the block, change values, add the id to `UI_THEMES` in
  `server.ts` and to `UiTheme` in `types.ts`. No rule anywhere else needs to know it exists — but every
  theme must define the full set, or tokens silently fall through to `:root` and mix two palettes.
- Stored in the DB as `ui_theme` and validated server-side, because the value lands in a `data-theme`
  attribute: an unknown name falls back to the default and looks like the setting failed to save.
- **Mirrored to `localStorage` purely as a paint-time cache.** The DB is the source of truth, but it is a
  round trip away and the theme has to be on the first paint or the app visibly flashes between
  palettes. `main.ts` applies the cached value before mount; the real value overwrites it on load. This
  is the one legitimate localStorage use in the app — it is a cache, not state.
- The picker lives behind the wrench in `AppHeader`, in `AboutDialog` ("Preferences"), alongside the `instant_score_on_new_activity` checkbox (app behaviour, so it moved out of the AI-connection panel; saves on change like the theme), About
  and the on-demand update check.

## Visual language (`frontend/src/assets/style.css` **and 12 scoped `<style>` blocks**)

**The theme does not live in one file.** Twelve components carry their own `<style>` block —
`WorkoutDetailPanel`, `TitleBar`, `PauseDialog`, `MoveDayDialog`, `UpdateBanner`, `FreeTrainingCard`,
`SyncResult` and others — and they are part of the theme whether or not `style.css` knows about
them. A palette change applied only to `style.css` leaves whole panels in the old colours: that is
exactly how the workout detail block and the title bar stayed navy inside an otherwise warm app.
Any theme work has to sweep `.vue` files too, and match on **computed channel values**, not a
hand-written list of hexes — the navy that survived the first pass was all `rgba()`.


Dark surfaces, one blue accent. **`slate` is the default** — cool navy, bound to `:root`. `warm` exists
as an alternative and is worth understanding, because it came out of a real diagnosis: in slate the
accent shares its hue with everything around it (navy surfaces, slate text, a slate z1), so it never
fully registers as an accent. `warm` neutralises the surroundings so blue is the only blue thing on
screen. Luminance was matched across both, so contrast holds either way: 17.6 / 7.4 / 3.9 against a
card, accent at 5.05.

**Zone colours are exempt and must stay put** — `--z1..z5` (grey/green/cyan/orange/red) encode data and
have to stay mutually distinguishable. That also constrains the accent: it may not collide with the zone
ramp, which rules out green, cyan, orange and red. Blue is free, which is why it stayed.

- **Radius is a five-step scale** — `--radius-xs: 4px`, `--radius-sm: 8px` (inputs, notes),
  `--radius-md: 12px` (cards, dialogs, day cells), `--radius-lg: 16px`, `--radius-pill: 999px`
  (buttons, chips). There were **fourteen** ad-hoc values once. Use a token, never a
  literal. `50%` (circles) stays literal on purpose: that is geometry, not style.
- **Metadata is typography, not tags.** Workout types, RPE, feeling, execution scores and priority
  used to be filled pills: `background: rgba(colour, 0.12)` + `border-color: rgba(colour, 0.3)` +
  coloured text, repeated across eight colours. Six of them stacked read as a tag cloud rather than a
  training log, and that recipe is the loudest remaining signature of a generated UI. The variants now
  carry **only `color:`** — the word and its hue do the work, with no container. Do not reintroduce a
  fill to "make it stand out"; raise the weight or the contrast instead.
  - The one exception is `.zone-badge`, which keeps its fill because it is the legend for the zone bar:
    there the colour *is* the information.
- **One filled button per screen.** The primary action is solid; `.btn-secondary` outlines. A screen
  with two filled buttons has no primary action.
- **Text buttons carry no trailing glyph.** A label plus a decorative icon after it reads as
  decoration — the word already says what the button does. The only `<i>` left inside a button is the
  in-flight spinner, which reports state and now renders only while the action runs. Icon-only buttons
  (the round refresh/pause controls) are unaffected.
- **Card header icons** are a muted glyph beside the serif title — no tile (see Premium layer).
- **Icons sit next to a label, never inside a disc.** The tinted circles behind `.wc-icon` are gone.
  Face icons (check-in, post-ride feeling) and workout-type icons are deliberate and stay — those are
  places where a glyph carries meaning the word does not. Literal glyphs like `✓` in copy are not:
  they render in whatever the body font happens to have and never match the icon set. Use Font
  Awesome.
- **Depth comes from `--surface-0..3` plus a 1px `--hairline`**, not from blur or drop shadows. Current
  guidance is explicit that heavy shadows, glassmorphism panels and gradient KPI cards date within a
  year and cost legibility. `backdrop-filter` survives on exactly three rules, all **scrims behind a
  dialog** — a blurred backdrop is not glassmorphism. A panel that blurs what is under *itself* is, and
  none do any more. One shadow token remains, `--shadow-overlay`, for genuinely floating layers.
- **The accent is for things you can act on** — primary buttons, focus rings, active state. The settings
  dialog used to carry a brand-tinted border; spending the accent on decoration dilutes it everywhere
  it actually means something. Zone colours (`--z1..z5`) are exempt: those encode data.
- **`font-variant-numeric: tabular-nums` is set on `body`.** The app is mostly numbers, and with
  proportional digits a changing value visibly shifts its neighbours.
- **Positive letter-spacing belongs on small uppercase labels only.** On mixed-case headings it is the
  dated, webby look — `.card-header h2` is negative. Don't "fix" the uppercase labels to match.
- `.glass-panel` is a legacy class name: it is now just background + hairline + radius, and never had a
  `backdrop-filter` of its own.

### Premium layer (`frontend/src/assets/premium.css`)

The athlete asked for a look that reads as **elite and premium** — the reference is Whoop, Oura,
Apple Fitness, Rapha — with the layout unchanged. It is a **separate stylesheet loaded after
`style.css`** (`main.ts`): `style.css` owns layout and the theme tokens, `premium.css` owns the
look and feel. Where the bullets above conflict with it, this section wins.

**Four passes got here; don't drift back.** A HUD look (scan lines, brackets, slanted buttons,
glows) was "too futuristic"; a squared tech face in italic caps still read as a game; condensed
race-bib caps read as sporty but not premium; an editorial serif for titles read as "90s". What
landed is a modern sans system plus space: no animation, no skew, no glow, no gradients on
controls, no all-caps titles, no serif.

- **Two families, three roles.** `--font-numeric` (Inter Tight) carries titles at 600 with tight
  tracking (-0.015em), kept small (card titles 1.1rem — the athlete rejected both 1.5 and 0.95; ride stats 0.84rem regular weight (bold was tried and dropped) — just under the 0.86rem ride title, which must stay dominant — and week dates 1.05rem — bigger numerals were far too large) and numerals at 400 — ride stats, week dates, HR inputs — set like a
  watch face. `--font-main` (Inter) is the interface. Eyebrow labels are Inter 600, ~0.68rem,
  uppercase, tracked 0.14em, muted. Loaded in `frontend/index.html`.
- **Soft geometry.** The radius scale was raised (see above). Buttons, chips and the
  check-in note are pills; icon buttons and check-in faces are circles.
- **Depth is a faint top highlight plus a soft shadow** on cards (`.glass-panel`) — a deliberate
  exception to the "no drop shadows" bullet above. Inner panels are `--surface-2` with no border
  until hover. The card header icon is a muted glyph, no tile.
- **Rides read top to bottom** — name, date, a row of large numerals, then RPE/feeling.
  `.activity-details-main` is `display: contents` so its children can be ordered around the stats
  row; beside the title, the numerals squeezed the ride name into a one-word column.
- **Workout type is one custom property.** `.wt-sprint … .wt-rest` set `--wt`; the next-week chips
  use it as a left bar. Week cells carry **no** type colour of their own — only the coloured icon and
  label. A coloured bar per cell was tried and removed: next to the accent frame of the selected day
  the colours fought each other. Selection (`WeekDayCell.vue`) is an outline, never a fill.
- **One set of measurements** (the "Final pass" block in `premium.css` — measured in the browser,
  not eyeballed): inner panels (check-in, ride, workout detail) pad `1rem 1.25rem`; callouts
  (Assessment, Focus, Why, coverage note) pad `0.75rem 1rem`; blocks in the training card sit
  `1rem` apart. Big dialogs (Connections, Training Profile) inset header, body and footer by the
  same `2rem`, so the title lines up with the content. Small dialogs are all `400px` wide with a
  `1rem` gap (sync result excepted — it lists workouts); every dialog title is `1.05rem` with an
  accent icon, except where the colour means something (amber pause, red skip). Filled and
  outlined buttons are the same height — non-outline buttons carry a transparent 1px border. Phone
  overrides are re-applied after that block, because it comes later in the file.
- **Phones (≤640px), checked at 390 and 360px wide with nothing overflowing.** The dashboard
  grid is `minmax(0, 1fr)` with `min-width: 0` on columns and cards — a plain `1fr` track never
  shrinks below its content and pushed every card ~100px past the right edge. Below 480px week
  cells show only the type icon (the name is in the detail panel on tap): "Threshold" has no
  hyphenation point that fits a seventh of a phone. The check-in stacks question → faces spread
  across the row → note with Save. Every dialog sits 16px from the screen edge with a 20px inset.
- **`.app-container` needs `width: 100%`.** It is a flex item with `margin: 0 auto` inside the column-flex
  `.dashboard-shell`, which sizes it to its content instead of stretching it. Long content (the first-plan
  intro, a full plan) hid that; while the very first plan generated, the short "Updating…" line shrank the
  whole dashboard to ~1030px and centred it.

## App header (`components/layout/AppHeader.vue`)

Replaced a small "Connected · 158 / 180 · wrench" pill (`MenuBar.vue`, gone) that the athlete found
underwhelming and that said almost nothing about the app's state. It is a card like the ones below it, the
same width, with the cards' 1.75rem content inset so the wordmark lines up with them.

- **Browser: a card** above the dashboard, with the brand (icon + "Velomate") on the left. **Electron: the same
  header teleported into the title bar** (`#titlebar-menu-slot` in `TitleBar.vue`), with the title bar's own brand
  in front and the window controls after it. A version that left Electron with a bare title bar and the header as
  a second bar underneath was rejected: in Electron the bar must be integrated. To fit the label-over-value items
  the title bar grew from 38px to **56px**, now one variable, `--titlebar-h` on `body.is-electron`, which every
  offset that makes room for it uses (body padding, `.app-shell` height, the settings panel and Training Profile
  modal positions). macOS gets `trafficLightPosition { x: 16, y: 21 }` to centre its buttons in the taller bar. In
  the title bar the header's empty space stays draggable and only its buttons are `no-drag`.
- **Startup focus quirk (Electron)**: something outside the app focuses the first header button ~350ms after the
  window opens (no Velomate code calls `focus()` then). It left a focus ring and an open tooltip on "Garmin" at
  every launch, so both wait for real keyboard navigation: `keyboardNav` turns on with Tab and off on pointerdown.
- **Status items read like the Trend card's header stats** (eyebrow label over a value), not as filled chips
  (visual language: metadata is typography). Each is a button to the screen that fixes it, and each has the
  app's data tooltip (teleported, `.ride-tooltip` variant) saying *why*:
  - **Garmin**: connection dot + "Synced 3h ago"; warns (amber triangle, never colour alone) when not connected
    or when the last sync (`analysis.updatedAt`) is more than `STALE_SYNC_HOURS` (48) old.
  - **AI coach**: the selected preset's name (Accurate / Super fast / the custom ID), "Updating…" with a spinner
    while the active mode's store regenerates, and in the tooltip whether the last plan came from a fallback
    model (`gemini_last_model` ≠ `gemini_model`). The settings are re-read when a generation finishes.
  - **Heart rate**: "158 / 180", with a warning when the zones look set too low, by the **same two rules as
    `buildHrCalibrationLines()`** in the backend (peak recorded HR > Max HR + 2; a 60+ min ride in the last 90
    days averaging above LTHR), so the header and the coach never disagree. The tooltip **names the rides** behind each
    warning (date, minutes, avg or max HR; three, then "and N more"), and those rides carry an amber triangle beside
    their Avg HR in the list. The rules live once, in `utils/hrCalibration.ts`, used by the header and `ActivityItem.vue`.
    Clicking opens the training profile.
  - **Power**: the FTP ("215 W", or "No FTP"), only for an athlete with an FTP or a recent power ride, and not on
    phones (no room for a fourth item). Warns by the coach's FTP CALIBRATION rule (95% of the best 20 minutes > FTP
    × 1.03); the tooltip gives the source and the 20-minute best. Clicking opens the training profile.
  - **Training · Paused** appears only while training is paused.
- **Actions** on the right use the same glyphs as the dialogs they open: `fa-user-gear` (Training Profile) and
  `fa-wrench` (Preferences). A `fa-sliders` button looked unrelated to the dialog and was replaced.
- Narrow screens (≤ 820px): the status row moves under brand + actions and **never wraps** (between 641 and
  ~760px the last item used to drop onto a row of its own). It needs `flex-basis: 100%`, not `width`: the base
  rule's `flex: 1` sets a zero basis that wins over a width. At ≤ 480px Garmin's value is only the age ("3h ago",
  `compact`), since "Synced just now" made it the widest item. Fits on one row down to 340px wide.

## "?" help panels (`components/ui/HelpPopover.vue`)

The Trend card's explanation panel, made reusable after the athlete asked for the same treatment wherever an
explanation is needed. Now on **Trend** ("How these numbers work"), **AI Training Plan** ("How your plan works":
the two weeks, how it reads you, when it changes, the score bands, the fatigue/load labels, the controls), **Free
Training** (one workout, readiness, syncing and matching, when it changes, scores) and **Recent Rides** (RPE,
feeling, rating a ride, coach score). Content goes in the default slot as a `dl.help-list` (a `dt` may start with
an icon); `#foot` is an optional muted footnote. The panel is **teleported and `position: fixed`** under its button,
clamped to the viewport, because the Rides and Training cards clip their overflow. Styles are global in
`premium.css` ("Help panel"). When a rule in the app changes (score bands, readiness), update these texts too:
they state the rules as facts.

## Trend card (`components/trend/`)

A full-width card above Rides and Training: the athlete's **own** view of their trend, so they can judge
what they can handle without the coach telling them. It is plain arithmetic over the stored rides
(`utils/trainingLoad.ts`), computed in the frontend, and **never sent to the AI**: what it shows must not
depend on what a model decided to say.

- **Load per ride = Edwards zone TRIMP**: minutes in zone N count N times. It uses Garmin's own
  `timeInZones` split (based on Garmin's max HR), so a Velomate HR profile set too low does not inflate it
  (gotcha 25). A ride without zone data is placed whole in the zone its average HR falls in (50/60/70/80/90 %
  of the higher of profile max HR and peak recorded HR); a ride with no heart rate at all, by its power IF
  when it has power and there is an FTP, else Z2 (see "Power meter").
  **A strap that dropped out mid-ride** (split covers < 90% of the ride and ≥ 10 min are missing,
  `hrGapMinutes()`; complete splits cover 92-100%) keeps its measured minutes and gets the missing ones in
  one zone: by IF when it has power, else by average HR, else Z2. A real 178-min ride came back with 23
  min of split and counted as load 90 instead of ~550. The ride details draw only the measured split and
  say how much was missing. The backend has the same helper: `hr-dropout=N` on the ride line (explained in
  `activity-data-notes.md`), a note in `describeRideForScoring()`, a TRAINING LOAD line, and such a ride
  counts as a hard effort by IF too.
- **Fitness / Fatigue** are exponentially weighted daily load over 42 / 7 days, from the first stored ride,
  rest days included (the decay is half the picture). **Form = yesterday's fitness − yesterday's fatigue**:
  how fresh you start today. Its word (Transition / Fresh / Neutral / Building / Overreaching) uses
  intervals.icu's bands on form **as a % of fitness**, so it reads the same at any fitness level.
- Layout: header row with the three numbers (they stay when the card is folded), range presets 3M / 6M /
  1Y / **Custom**, a table toggle and a fold button (`trend_collapsed`, in the DB, not localStorage). The range
  and the table toggle are persisted too (`trend_view`), so the card opens the way it was left. Custom shows
  two date fields above the chart, seeded from the range on screen, clamped to the stored history and kept
  at least 14 days apart; the chart, the bars' days-elapsed divisor and the table all end at the range's last
  day (`rangeEnd`), which for a custom range can be in the past. The three header numbers stay today's. Below: **one**
  chart (`TrendChart.vue`) with the fitness and fatigue lines over weekly stacked bars by zone. The bars are
  the week's **average daily load** (zone TRIMP / days elapsed in that week, so the current week is not read
  as nearly empty on a Monday), not hours: that is the lines' own unit — fitness is the 42-day average of
  exactly that — so it all shares one y-axis. A first version had a separate hours-per-week chart; the
  athlete expected the bars inside the line chart, and hours on the same plot would have needed a second
  y-axis. Hours and minutes per zone are in the tooltip and the table. The axis carries its unit
  ("load / day") because without it the athlete read the scale as belonging to the lines only; on hover
  each element also shows its own value beside it (line values next to the crosshair dots, on the side
  away from the tooltip; "51/day · 2h02" on the cap of the hovered week's bar), in text tokens with a
  surface halo. That replaces a second axis, which is the usual PMC-chart answer and the one to avoid.
- **Form is the shaded gap between the two lines**, not a line of its own: violet where fitness is above
  fatigue (fresh), pink where fatigue is above it. Each half is the same polygon (fitness forward, fatigue
  back) clipped to the area above the other line (`clipPath` ids are per instance). The athlete rejected a
  form strip under the chart and wanted form "between the lines", and form cannot be a positive line on the
  main axis: it is a difference, so any always-positive version would need an invented offset. "Form" in
  the legend toggles the band; it also disappears when either line is hidden. The tooltip leads with form,
  set like the header stat (eyebrow, figure, word); an accent edge and a bigger figure read as too loud.
- **Early days**: before `FITNESS_DAYS` (42) of history (`historyDays` on each `DayPoint`) the form word is
  **"Early days"**, not a band. Fitness climbs from zero at the first stored ride, so a new athlete read
  "-25 Recovering" after three rides. Short ranges (≤ 60 days of points) label Mondays ("27 Oct") instead of
  month starts, which left a new athlete's chart with a single "Nov" under it. With no rides at all the card
  shows one line of text and no controls.
- **Low-volume words**: at ≤ 2 rides/week (`ridesPerWeek` on each `DayPoint`, trailing 28 days) the outer
  bands are renamed, Overreaching → **Recovering** and Transition → **Rested** (`LOW_VOLUME_LABELS`). One ride
  moves a low-volume athlete's numbers so far that the intervals.icu words overstated a normal rhythm. The
  numbers are unchanged; the help panel says so.
- **Feel and Plan rows** under the chart, on the same x-axis, as HTML (Font Awesome faces and workout icons,
  the same glyphs and feeling colours as the check-in strip and ride ratings). Feel = the day's check-in,
  else the longest ride's post-ride feeling; RPE and the note are in the tooltip. Overlapping icons collapse
  and the **worse** feeling wins. Plan = the coach's session per day (faded when skipped), only as far back
  as the app keeps it: the plan's rolling 14 days of history, or free mode's completed suggestions. Check-ins
  come from `GET /api/checkins?from=` (the strip's `/api/checkin` returns only 10 rows), refetched when
  today's answer changes. Hover works over the rows too (the listener is on the wrapper, not the svg).
- **One data tooltip for the whole app** (`.trend-tooltip` + `.tt-*`, in `premium.css` under "Data
  tooltip", not in a component), used by the Trend chart and the header (`.ride-tooltip` variant).
- **Rides have a details block, not hover tooltips** (`ActivityItem.vue`, styles under "Ride details" in
  `premium.css`). The ride rows used to carry two hover tooltips (the numbers, the rating row). With power,
  zones, the heart rate warning and the coach's full note they had become a page of text that vanished when
  the mouse moved, and nothing on the card said they existed: the athlete missed the power figures entirely.
  Now a click on the ride (or its **Details** toggle, `aria-expanded`) folds open an inline block: distance
  and speed, duration and load, heart rate with the profile zone it averaged in, power (average, NP + IF,
  best 20 min), Garmin's time in zone as a flat bar in the zone ramp with minutes per zone, the ride's share
  of the heart rate warning, how it felt and the coach's score with its note in full. Several rides can be
  open at once to compare. Clicks inside the open block do not fold it (text can be selected); the pencil or
  "Rate this ride" opens the rating editor, which hides the block while it is open. A ride with power gets a
  fourth stat, **Avg power**, on the card itself (`--stat-cols` keeps the grid at 3 columns otherwise). The
  hover/tap machinery that told a tap from a click (`utils/pointer.ts`) went with the tooltips.
- **Preferences uses the big dialog** (`tp-*`, the same as Training Profile and Connections): it was a
  360px confirm-style box that looked like a different app next to Training Profile. Sections: Appearance,
  AI coach, Updates (packaged only), About; settings still save on change, the footer only has Done.
- **AI Training Plan's header icon is `fa-calendar-week`** (the card is a schedule); the brain stays the
  AI's mark elsewhere. The Trend chart's Plan row legend uses the same calendar. The ride row lost its own `title` for the same
  reason (the pencil keeps one). The rating row itself is 0.76rem: under the stats (0.84) and title (0.86).
- **The card is `z-index: 2`**: the tooltip and help panel hang over Rides and Training, whose inputs painted
  on top of them otherwise. The help panel scrolls inside `max-height: calc(100dvh - 14rem)`. Zone minutes in
  the tooltip sit on one line and the coach's note is clamped to two, to keep the tooltip from running far
  past the card.
  Zones are labelled just "Z1".."Z5" everywhere on the card (the athlete asked for the names to go).
- **The explanation lives behind a "?" next to the title** (`.trend-help`, a floating panel: Escape, its
  close button, the "?" or a click outside closes it; focus moves in on open and back to the "?" on
  Escape). It explains load, fitness, fatigue, form, the bars and click-to-hide. It does **not** mark
  today's band: the athlete already reads that in the Form figure in the header and asked for it out. The bands come from `FORM_BANDS` in `trainingLoad.ts`, which `formLabel()` uses too, so the help
  text cannot drift from the logic. The note that used to sit under the chart moved in there.
- **Click-to-hide**: clicking a line, a bar segment, a row label (Feel / Plan) or a legend item hides that
  series (a whole line, one zone in every week, or a row); the legend is the way back and is a
  keyboard-reachable toggle (`aria-pressed`). **What is hidden is persisted** (`trend_hidden`, optimistic
  write through `settingsStore.saveTrendHidden()`), so it survives a reload. Feel and Plan only get a legend
  entry when the range has something to show.
  The y-axis rescales to what is visible. Only `.hit` (lines) and `.seg` (bars) take pointer events:
  the crosshair dot lands exactly under the pointer and the fitness area wash covers most of the bars, and
  each of them swallowed clicks until made `pointer-events: none`.
- Built by the dataviz method: 2px lines, 10% area wash, bars ≤24px at 55% opacity (they sit behind the
  lines) with a 4px rounded top and a 2px surface gap between zones, solid hairline grid, end labels never nudged (on collision only Fitness keeps its label),
  crosshair + one tooltip with every series (72% opaque, no blur and no shadow, so the chart stays visible
  under it, at the athlete's request), a table view with every value. The line colours are palette
  slots 7 + 5, validated per theme surface; in the light themes Fatigue sits at 2.7:1, which the end labels and
  the table view are the required relief for. Bars use the zone ramp (`--z1..z5-color`), whose meaning they share.

## Frontend architecture (Vue 3 + Pinia + Vue Router)

The old vanilla-JS `setView()`/`currentView`/hidden-class toggling and `setRecState()` machinery is gone — replaced by Vue Router + a navigation guard, and by Pinia's reactive state.

### Routing (`frontend/src/router/index.ts`)
3 routes — `/setup` (SetupView), `/profile-setup` (ProfileSetupView), `/` (DashboardView) — plus a catch-all → `/`. A `router.beforeEach` guard (an explicit port of the old `maybeEnterDashboard()`) inits the `auth` + `settings` stores in parallel, then redirects: not logged in or AI not configured → `/setup`; HR setup incomplete → `/profile-setup`; otherwise away from setup screens → `/`.

### Pinia stores
- **`auth.store.ts`** — `isLoggedIn`, `loaded`, `showMfa`. `init()`, `refresh()` (polled every 30s), `login()`, `submitMfa()`, `logout()`
- **`settings.store.ts`** — `geminiConfigured`, `setupComplete`, `maskedKey`, `preferredLongRideDays[]`, `geminiModel`, `inactivityPauseDays`. `init()`/`reload()`, `saveAll()`, `saveInactivityPauseDays()`, `disconnectGemini()`, `savePreferredDays()`, `markSetupComplete()`
- **`recommendation.store.ts`** — `state: RecState` (`'not-configured' | 'no-plan' | 'loading' | 'loaded' | 'error' | 'paused'`), `recommendation`, `pausedSince`, `pauseReason`. `fetchCached()`, `refresh()`, `skipToday()`, `reschedule()`, `pollForUpdate()` (polls every 4s up to 10× for a changed `generatedAt` after a non-blocking backend regen), `pauseTraining()`, `resumeTraining()`, `syncWorkouts()`
- **`freeTraining.store.ts`** — free mode's counterpart to `recommendation.store`, same state-machine shape: `state: FreeState` (`'not-configured' | 'no-suggestion' | 'loading' | 'loaded' | 'error' | 'paused'`), `suggestion`, `history[]`. `fetchCached()`, `refresh()`, `dismiss()`, `syncWorkout()`, `pollForUpdate()`, `pauseTraining()`, `resumeTraining()`
- **Explicit refresh is one continuous busy state** (both stores). `refresh()` resolves only after the new plan/suggestion is in, exposing `refreshStep` (`'garmin'` → `'ai'`) for the status line, and returns a `RefreshOutcome` the card reports as a toast — including `'unchanged'`, because an AI that looked again and kept the same thing is otherwise indistinguishable from nothing happening. It used to resolve after the Garmin step, so the button stopped spinning exactly when the slow part began. Failure is detected by the GET's `regenerating` going false with `generatedAt` unchanged — only for refresh (`detectFailure`), never for the speculative mount-time poll, which waits on a generation that may not have started yet. While anything regenerates, the card content is dimmed and non-interactive (`.ai-rec-content.is-updating`) and sync/dismiss are disabled: they would act on a plan that is about to be overwritten.
- **Polls wait for as long as the backend is working.** `maxAttempts` counts only polls on which nothing is in flight; while `regenerating` is true a poll continues up to `POLL_HARD_CAP` (10 min). Every confirmed action used to give up after 80s, which Accurate routinely exceeds, so the plan landed unseen. Free mode's GET answers `{ noSuggestion, regenerating }`: right after a dismiss there is no current row until the replacement is written, and the poll read that as failure after 4s, leaving the dismissed workout on screen and syncable.
- **Nothing is frozen at mount.** `useClock()` is one shared minute timer for "now" and "today" (week grid, Trend chart, the header's stale-sync warning); the packaged window stays open for days. `DashboardView` also reloads rides and the active card from the DB every 10 minutes, so the backend's hourly sync and regenerations show up.
- **A re-fetch never blanks what is on screen.** Both stores' `fetchCached()` only enter `'loading'` when there is nothing to show yet; with a plan or suggestion already loaded they swap the data in silently, and a failed background re-fetch keeps it. Before this, the dashboard's post-Garmin-sync `loadActiveMode()` flashed "Updating AI Training Plan…" for seconds on every launch and refresh.
- **First paint is gated** (`utils/boot.ts`, `html.app-booting #app { visibility: hidden }`): `main.ts` preloads Inter, Inter Tight and Font Awesome and reports `'fonts'`; `DashboardView` reports `'view'` after its first data load (other routes report it from `router.isReady()`). The app then appears in one go; a 1.5s timeout reveals it regardless. Recorded frame by frame, the staged paint it replaces was: fallback font without icons, then fonts and icons swapping in, then the plan card's placeholder. The Electron window's `backgroundColor` matches slate `--surface-0` for the same reason.
- **`checkin.store.ts`** — `today`, `history[]`, computed `answeredToday`. `fetch()`, `save()`, `clear()`. Backs `DailyCheckinStrip.vue`, which is rendered by **both** `AiPlanCard.vue` and `FreeTrainingCard.vue` (loaded state only), above their scroll area.
- **`profile.store.ts`** — `profile`, computed `hrLabel`. `fetch()`, `save()`, `setFromDashboard()`
- **`activities.store.ts`** — `activities[]`, `analysis`, `loading`. `loadFromDb()` (DB-only, fast), `syncFromGarmin()` (full refresh, also updates profile store)

### Views
- **`SetupView.vue`** — checklist ("Connect Garmin", "Add AI API key") → opens `SettingsPanel` modal; no inline login form
- **`ProfileSetupView.vue`** — HR profile form (`HrZonesBar` preview), preferred long-ride days, free-text goals, auto-pause threshold. Also usable as a dashboard modal (`modalMode` prop, "edit profile"). Suggests maxHR/LTHR from `analysis.estimatedMaxHr/estimatedLthr` on mount
- **`DashboardView.vue`** — `AppHeader`, `ActivitiesCard`, `AiPlanCard` **or** `FreeTrainingCard` (by `settings.freeTrainingMode` — only the active mode's store is ever loaded or polled), `SettingsPanel`, teleported `ProfileSetupView` modal. Loads activities from DB, starts auth polling, fetches cached recommendation, silently polls for a fresher plan if one is regenerating in the background

### Key helpers
- `useTimeAgo()` composable (`composables/useTimeAgo.ts`) — same logic as the old vanilla `timeAgo()` helper, used in `ActivitiesCard.vue`/`LoadAssessment.vue`
- `isElectron()` / `electronAPI()` (`utils/electron.ts`) — feature-detect the Electron preload bridge
- `buildWeekWindow(plan, startOffset)` (`utils.ts`) — shared by `WeekGrid.vue` and `NextWeekSummary.vue`: slices a real 7-day window out of `weeklyPlan`, rolling from today (`This Week` = offset 0, `Next Week` = offset 7 — NOT a fixed Mon–Sun calendar week; that was tried and reverted because it shows fewer of the imminent days in full detail the later in the week "today" falls, worst case a Sunday start showing only today). Any date missing from `weeklyPlan` becomes a placeholder (`isPlaceholder: true`) — **never** a fabricated real rest day. A placeholder dated before today is additionally flagged `isPastPlaceholder: true` and rendered as quiet "No data" (`WeekDayCell.vue`/`WorkoutDetailPanel.vue`) rather than the actionable "Not planned yet" — dead code with the current rolling-only offsets (0 and 7 never produce a past date), kept as a harmless safety net in case a non-zero-or-positive offset is ever reintroduced. `describeCoverageGaps()` only counts non-past placeholders toward its "refresh to extend it" note for the same reason — but it's only wired up in `WeekGrid.vue` ("This Week"); `NextWeekSummary.vue` dropped it since a coverage gap 7-13 days out is expected/normal rather than something to flag.

---

## Profile setup flow

1. **`/setup`**: user connects Garmin + enters Gemini API key via the `SettingsPanel` modal
2. **`/profile-setup`**: auto-fetches Garmin rides to estimate maxHR/LTHR; user confirms or adjusts, sets training mode (free vs. planned), preferred long-ride days, goals, auto-pause threshold
   - On confirm: saves profile to DB (+ `config.json`), marks `setup_complete=1`, triggers first-plan generation
3. Router guard redirects to `/` (dashboard)

Also reachable as a **modal** from the dashboard (`modalMode=true`) without leaving the dashboard route.

---

## HR zones (backend calculation)

```typescript
// profile.service.ts — calculateDefaultZones(lthr, maxHr)
z1: 0          → round(lthr * 0.65)
z2: +1         → round(lthr * 0.80)
z3: +1         → round(lthr * 0.89)
z4: +1         → lthr
z5: lthr+1     → maxHr

// Thresholds used for zone classification elsewhere:
z4min = round(lthr * 0.89) + 1
z5min = lthr + 1
```

---

## Power meter

Added when the athlete got a 4iii power meter on **one** of their bikes. Power is **supplementary to heart
rate**, never a replacement, and that decision shapes everything below: the athlete rides bikes without a
power meter too, and Velomate cannot know which bike gets ridden on a given day.

- **Data**: `normPower` and `max20MinPower` per ride, from Garmin's activity list summary (`normPower`,
  `max20MinPower`, fallback `normalizedPower` / `maxAvgPower_1200`). **Not yet confirmed against a real ride
  on this account** when written: `fetchCyclingActivities()` logs the power keys of the newest power ride, and
  `GET /api/debug/garmin-power-data` dumps everything. Check one of the two after the first power ride.
  NULL (not 0) means no power meter on that bike.
- **FTP lives in `settings`, not the `profile` row.** That row is written with INSERT OR REPLACE by callers
  that know nothing about power, and any of them would wipe it. `getActiveProfile()` attaches the power
  fields to every profile response. FTP follows Garmin's (read on every sync by `fetchGarminThresholds()`,
  from user settings or `/biometric-service/biometric/latestFunctionalThresholdPower/CYCLING`, matched by
  field name, also unconfirmed) until the athlete types a different value; entering Garmin's own value or
  clearing the field goes back to following Garmin. The 95%-of-best-20-minutes estimate is only ever a
  suggestion in the form, because it is only right after an all-out 20-minute effort.
- **Prompt**: a `power` column on every ride line (`avg= np= if= best20= max=`, or `power=n/a`); IF is
  computed in code (rule 20). `{{POWER_PROFILE}}` under HR PROFILE gives the FTP and best 20 minutes, plus
  an **FTP CALIBRATION** line when 95% of the 20-minute best is more than 3% above the FTP (the power
  counterpart of gotcha 25). It is **empty for an athlete with no FTP and no recent power ride**, so their
  prompt is unchanged. `ACTIVITY_DATA_NOTES` says `power=n/a` carries no information, power decides what was
  ridden and HR/rpe/feeling what it cost, ride-wide IF understates interval sessions, and no watts in labels.
  The rubric adds that power removes the HR-lag blind spot for sprints.
- **The reverse case, power without heart rate** (strap forgotten), is handled explicitly, because every
  HR-derived figure silently reads such a ride as easy. An all-zero zone split is stored and parsed as **no
  data** (`parseZones()`, the activity mapping and `zoneMinutes()` in the frontend), never as a zero-load
  ride. The ride line says `hr=n/a` instead of `0bpm`, and `describeRideForScoring()` (shared by the plan's
  compliance block and free mode's suggestion history, now with power) says "no heart rate data".
  `buildTrainingLoadBlock()` counts a ride without HR zones as a hard effort when its IF ≥ `HARD_RIDE_IF`
  (0.85, 20+ min) and adds a line naming the rides the zone totals cannot see; both appear only when such
  rides exist. The Trend card places a ride without any HR (no split, no average) in **one zone by its IF**
  (`zoneFromIntensity()` in `trainingLoad.ts`: < 0.55 Z1, < 0.75 Z2, < 0.85 Z3, < 0.95 Z4, else Z5, the same
  whole-ride bands the coach gets), exactly like the existing average-HR fallback places a ride without a
  split; without power or FTP it stays Z2. A ride **with** heart rate is never re-scored by power. The ride
  tooltip hides "Time in zone" for such a ride, since it is an estimate, not a measured split.
- **Deliberately not done**: power targets on Garmin workouts (a watt-only workout is useless on a bike
  without a meter; HR targets work on all of them) and power-based load in the Trend card for rides that
  have heart rate (counting power rides as TSS and the others as TRIMP would make the fitness line jump with
  the choice of bike, and gotcha 28 keeps the chart on Garmin's HR zone split; the no-HR fallback above is
  the only place power reaches the chart). Revisit both only with a reason that survives
  "the athlete rides more than one bike".
- **UI**: a Power section in Training Profile (FTP field plus **one** "Derived from your data" suggestion row,
  built like the heart rate one above it: Garmin's FTP, or the 20-minute estimate when Garmin has none or it
  beats Garmin's by > 3%; it disappears once the field holds that value), NP + IF and best
  20 min in the ride stats tooltip, a Power entry in the Recent Rides help panel. Two form rules that fix
  real bugs: the form only sends `ftp` once the athlete typed or picked a suggestion (`ftpTouched`), or a
  save made after Garmin updated the FTP would pin the stale value as `'manual'` for good; and the
  20-minute estimate is only offered when there is no FTP or it is > 3% **above** it, because a best
  effort is a lower bound (easy rides would otherwise talk the athlete into a lower FTP).

## Workout sync to Garmin

`POST /api/sync-workouts` → `syncAndScheduleWorkouts()` in `workout.service.ts`:
- Requires an active Garmin session; throws `'Not authenticated.'` otherwise
- Uses `getStoredProfile() ?? loadProfile()` (DB-first, `config.json` fallback) for HR-zone targets
- Only syncs types actually `'planned'` in the current plan (`SYNCABLE_TYPES = ['Sprint','VO2Max','Threshold','Tempo','LongRide']`); falls back to syncing all 5 if none are planned
- **LongRide's main block uses `LapPressDuration`** (open-ended, athlete presses Lap to finish) — but only when the LongRide has exactly **one** work block; with two (e.g. Z2 then Z3) both keep their timers, or the planned durations would be lost. All other steps use a fixed `TimeDuration`
- Replaces the previously synced `"Velomate - ..."` workouts to avoid duplicates, **after** the new week is uploaded, never before: deleting first meant one failed upload left half a week on the watch. If an upload fails, what this sync already uploaded is removed again, so the old week stays intact. Free-mode workouts are recognised (their names rebuilt from the stored suggestions) and kept
- Prefers the AI-generated `structure` per entry, **after `sanitizeStructure()`**; falls back to hardcoded `FALLBACK_STRUCTURES` only if nothing usable is left, and reports `usingFallback[]` so the frontend can prompt a regenerate. The fallbacks follow the same shape rule: the last interval goes straight into the cool-down.
- Schedules the workout on `scheduleDate` (date of the first planned Threshold entry, computed frontend-side); if scheduling fails post-upload, still returns the workout with a `scheduleError` rather than failing the whole request
- `devDumpWorkouts()` writes built workout JSON to `./tmp/garmin-workouts/{timestamp}/` when `DEV_WORKOUT_DUMP=true`

---

## Daily check-in

The only signal that does not require riding. Everything else Velomate knows about an athlete's
state hangs off an activity, which left every rest day — and the bad night before one — silent, and
meant the single most important input in a "listen to your body" app could only be entered on the
watch, after a ride.

- **It is not RPE.** RPE lives per activity and syncs to Garmin; a check-in is per *day*, answers the
  days with no ride at all, and stays local — Garmin has no field for it. The two deliberately share
  the 1-5 feeling vocabulary (not the 1-10 RPE scale) so "3" means one thing everywhere.
- **Only ever today.** `upsertCheckin(localDate(), …)` is the single writer; nothing asks about or
  backfills an earlier day. History is read-only, for the prompt and the strip.
- **Picking a face is a selection, not a commitment.** Nothing is written until Save. An earlier version
  saved and re-planned on the tap itself, which made it impossible to add a note and spent an AI call on
  what the athlete thought was just selecting. Layout is fixed: faces row, note field, Save.
- **It sits at the top of the training card**, in both modes, above the card's scroll area — how the
  athlete feels today is the first input to everything shown underneath, so it must not scroll away. It
  lived above the rides list first, which put it nowhere near the thing it actually drives.
- **It stays ignorable.** A compact block, never a modal, no badge, no nagging. Skipping a day is a valid
  outcome, not a failure state — and absence is explicitly meaningless to the prompt.
- **Clear is not "rate yourself Normal".** `DELETE /api/checkin` removes the row, so the day reads as never
  answered and the prompt carries no line for it; a 3/Normal is still an answer the model weighs. Clearing
  re-plans too — the previous plan was built on a line that is now gone — but only when there was actually
  something to remove.
- **Re-planning requires new information.** `POST /api/checkin` compares against the stored answer for
  today and skips `triggerAdaptiveRegen()` when feeling *and* note are unchanged: the plan was already
  built on exactly that input, so regenerating would spend a call to arrive at the same place. Saving the
  same answer twice is therefore free, and `regenerating` in the response is the honest signal for whether
  the UI has anything to poll for.
- One row per local date (`date` is the PK); re-submitting corrects it, because a check-in is a
  present-tense statement and the athlete is allowed to change their mind during the day.
- `feeling` reuses the **same 1-5 scale and labels** as post-ride feeling (1 exhausted … 5 strong), so
  the vocabulary means one thing everywhere — in the badges, in the check-in block and in the prompt.
- The optional `note` is the only channel for anything outside cycling. Velomate deliberately does not
  import non-cycling activities: RPE, feeling and this note are where the athlete integrates them. The
  prompt says so explicitly, so the model takes "ran 10k yesterday" at face value.
- `CHECKIN_NOTES` (shared by both modes) states that a check-in **outranks** anything inferred from HR
  or volume, and that **a missing day carries no information** — absence must never be read as "fine".
  `buildCheckinBlock()` returns an empty string rather than an empty header for the same reason.
- `CHECKIN_HISTORY_DAYS` is a window in **days (14), not a row count**. Checking in is optional and many
  athletes do it sporadically, so "the last N rows" could reach back months and present a bad day from
  five weeks ago under a heading the model is told to weigh above everything else.

### `triggerAdaptiveRegen(context)`

Both a ride rating and a check-in call this: the athlete said something new about their own state, so
the plan re-evaluates. Non-blocking, and the response returns `regenerating` so the UI knows whether
to poll. It declines only when there is no API key or training is paused.

**Deliberately not gated by `instant_score_on_new_activity`.** Every caller is the athlete typing
something, and reacting to what they just told you is the product. That setting governs the *automatic*
paths only — a ride arriving on a background sync, where call volume is unbounded and the athlete asked
for nothing. It used to gate this function too, which meant unticking a box labelled "Score new rides
immediately" silently stopped check-ins from doing anything at all: the core loop switched off by a
control that said nothing about it. If you add a caller here, first ask whether a human pressed something.

It also returns **`replacedSyncedWorkout`**, and this is not optional polish. In free mode this call can
displace a suggestion the athlete already pushed to their watch — `runFreeAutoCheck()` refuses to do that
on staleness alone, but reacting to how someone actually feels outranks that rule. The Garmin workout
stays on their calendar either way and only they can delete it, so the response names what was displaced
and the UI warns about it. Dropping that field would silently orphan workouts in Garmin.

## Training pause / resume

New feature not present in earlier versions of the app:
- `POST /api/training/pause` — sets `training_paused='1'`, `paused_since`, `pause_reason`
- `POST /api/training/resume` — counts rides completed during the pause window, clears pause settings, regenerates the plan with pause context passed into the Gemini prompt
- Auto-pause also triggers from `runGeminiAutoCheck()` after `inactivityPauseDays` of no completed workouts
- `RecState = 'paused'` drives `PauseDialog.vue` / the paused UI state; `GET /api/recommendation` returns `{ paused: true, pausedSince, pauseReason }` while active

---

## Free training mode

An alternative to the 14-day plan, toggled by `free_training_mode` under **Training Mode** in the training
profile form (`ProfileSetupView.vue`, reachable as the dashboard's "edit profile" modal) — it sits with the
other training preferences, not with the AI connection settings. Instead of a
schedule, the AI returns **one dateless suggestion**: the single best next workout, ridden whenever the
athlete likes. Deliberately built as a parallel track, not a rewrite of plan mode.

**The plan is never destroyed.** Suggestions live in their own `free_suggestion` table; the
`recommendation` row is left untouched, so toggling back restores the plan (stale, then refreshed by the
normal 23h auto-check). Toggling either way resets `gemini_last_generated` to `'0'`.

**What is reused vs. what differs**

| Reused verbatim | Free-mode specific |
|---|---|
| `ACTIVITY_DATA_NOTES`, `WORKOUT_TYPE_GUIDELINES`, `CALIBRATION_GUIDELINES`, `SCORING_RUBRIC`, `buildRecentActivities()`, `buildZoneString()`, `buildPreferenceLines()`, `buildPauseBlock()`, `buildTrainingLoadBlock()`, `formatActivityLines()` — shared; the first four now live in each mode's system instruction rather than in the per-call text | `buildFreePrompt()` — one-workout framing, `coachNote` instead of a calendar slot, `PREVIOUS SUGGESTIONS` compliance block keyed by `[id N]` |
| `buildFromStructure()`, `zoneTarget()`, `workoutLabels()`, `FALLBACK_STRUCTURES` in `workout.service.ts` | `syncFreeWorkout()` — one workout, deletes only an **exact name clash** instead of every `"Velomate - "` workout, so previously synced suggestions survive as history |
| `WorkoutDetailPanel.vue` (new `dateless` prop hides the day label + Skip/Move), `LoadAssessment.vue`, `SyncResult.vue` (new `singleWorkout` prop), `usePauseDialog`, `useConfirm` | `FreeTrainingCard.vue`, `freeTraining.store.ts` (its `history[]` has no list of its own — it only feeds free-mode execution scores to the rides in `ActivitiesCard.vue`; a "Recent Suggestions" list was removed as noise) |
| `buildPreferenceLines()` (goals block identical) | its `freeMode` argument swaps the "preferred Long Ride day" instruction for "the athlete chooses the day themselves" — there is no calendar to place a long ride on, and the UI says the same under those day chips |
| `/api/training/pause` + `/resume` (mode-agnostic; resume regenerates a suggestion instead of a plan) | `/api/free-training*` routes |

**Suggestion lifecycle** (`status` column):
`open` → `synced` (pushed to Garmin) → `completed` (a ride matched it) → scored by the AI on the next
generation. `dismissed` = athlete rejected it, or had it synced and never rode it; `superseded` = **the
athlete** asked for a different one before syncing it; `expired` = an automatic regeneration replaced it.
`insertFreeSuggestion()` retires the current row inside one transaction, so there is always at most one
`open`/`synced` row.

**`superseded` vs `expired` is not bookkeeping.** The prompt reads repeated rejection of a workout type as
a reason to stop offering it, so recording an automatic refresh as a rejection teaches the AI something
that never happened — and regeneration fires automatically on staleness, on a new ride, and on every
check-in. Only an explicit refresh passes `athleteRequested: true` to `generateFreeSuggestion()`.
`expired` rows are **left out of the prompt entirely** (`getFreeSuggestionHistory(depth, true)`): one
expires every day the athlete does not ride, so for a once-a-week rider they filled the whole
`FREE_HISTORY_DEPTH` window and pushed every ridden and scored suggestion out of view — and eight
identical lines in a row anchored the model on repeating that type. The UI still lists them.

**Rest is not a valid free-mode suggestion.** It is in `WORKOUT_TYPE_GUIDELINES` (shared) but the free
schema omits it, the STRICT RULES forbid it, and `_attemptFreeGeneration()` rejects it. A dateless rest
suggestion is something the athlete cannot ride, cannot sync and can never complete, so it would occupy
the mode's single slot until it expired. Recovery advice goes in `coachNote` + a `low` priority instead:
name the session they should come back to and say plainly that they should not ride it yet. `buildCheckinNotes(freeMode)`
is mode-aware for exactly this reason — telling free mode to "make it Rest" would be an instruction it is
forbidden to follow. Frontend guards (`isSyncable`, the `isRest` card header) stay as safety nets, because
suggestions stored before this change still render.

**Ride matching** — `findRideForFreeSuggestion(syncedForDate, syncedAt)` takes the **first activity on or after**
that date (Velomate-named wins, else longest of that day) **that started after the sync** (`startTime` is local,
so `syncedAt` is converted with `localDateTime()`). Without that, the morning ride that completed suggestion N
also completed N+1 when the athlete synced it at noon. Settling checks the row became `completed`, not merely
that the current id changed (a check-in regeneration during the sync changes it too). Deliberately forward-looking, unlike the plan's
strict same-date `classifyCompletedEntries()`: syncing Monday and riding Wednesday is still that session.

**The coach note sits directly under the check-in**, above the card's scroll area, not under the workout: in free mode it is mostly *when* to ride given how the athlete feels, i.e. the answer to the check-in. At the bottom of the card that link was invisible.

**Sync = the only date it ever gets.** `POST /api/free-training/sync` stamps `localDate()` (the day the
button was pressed) into `syncedForDate`, the workout name (`Velomate - Wed 27 Aug: Tempo`) and the Garmin
calendar slot — that press date is what makes a synced suggestion traceable afterwards, and the UI shows it
back as "Synced to Garmin on Wednesday 27 August".

**Auto-check** — `runGeminiAutoCheck()` delegates to `runFreeAutoCheck()` in free mode. Same shape minus
everything date-bound (no auto-skips): sync → settle a synced suggestion against new rides → regen if one
just completed (gated by `instant_score_on_new_activity`) → shared `maybeAutoPause()` → regen if >23h stale.
Two invariants:
- **The first suggestion is never auto-generated** — same rule as the first plan.
- **A `synced` suggestion is never replaced on staleness alone.** It is sitting on the athlete's watch and
  free mode has no deadline, so replacing it would mark it not-ridden and orphan the Garmin workout. Only a
  matched ride, an explicit refresh/dismiss, or the inactivity auto-pause moves it on.

**Inactivity clock** — free mode has no completed plan entries to stamp `last_plan_activity_date` from, so
`syncActivitiesFromGarmin()` stamps it from the most recent ride instead. Without this, auto-pause would
fire on an athlete who is training perfectly well.

**Switching mid-session** — `DashboardView.vue` watches `settings.freeTrainingMode` and calls `loadActiveMode()`.
Without it, toggling in the profile modal swaps the card while the store behind the newly shown one has never
been fetched, leaving it stuck on its initial `loading` state until a reload.

**Mode guards** — `requireMode(res, wantFree)` returns 409 when a request targets the inactive mode. Applied
to `/api/recommendation/refresh|skip-today|reschedule` and `/api/sync-workouts` (plan-only), and to every
`/api/free-training*` route (free-only).

---

## Route planner

A separate view (`/routes`, `RoutePlannerView.vue`) that shares nothing with the training plan beyond the
Garmin session and the AI key. The athlete picks a start, a bike type (road, gravel, MTB) and a distance,
and gets loops to discover: built around **Komoot Highlights** and drawn by cross-referencing **Garmin's
Trendline popularity routing** with **Komoot's routing**. A route is not a workout: nothing here reaches the
coach's prompt, and nothing the coach decides changes a route. The one link is read-only: each route shows a **training fit** (`trainingFit()` /
`nextSession()` in `route.service.ts`, the first row of the card's facts), its riding time against the coach's
next session (today's when still to ride, else the first this week; free mode's open suggestion; none while
paused). Good within 85-130% of the session's length (a Long Ride to 135%, its main block is open-ended), partly
down to 70% or up to 170%, poor beyond. It replaced a "Riding time" row that only said how the time was estimated. It has its own router file, its own
lazy-loaded frontend chunk (Leaflet is only fetched when the view opens) and its own stylesheet, so it
stays out of the dashboard's way.

**Popular is not the same as worth riding.** The first version drew every line with Garmin's popularity
routing and only *counted* highlights afterwards. The athlete's verdict after one gravel request: "too
linear", efficient roads instead of the ones worth riding, and mostly asphalt on a gravel route. All three
were measurable: Garmin's six best gravel loops from that start were 0-4% unpaved, and its line through the
same stops passed 6 highlights where Komoot's passed 13. The highlights and the surface are the evidence
for "worth riding", so they now decide the line, not just the score:

- **`crossReference()`**: every loop is routed by both engines at once, and compared **stretch by stretch**
  (a stretch runs from one stop to the next). A highlight passed is worth 1 (a segment 1.5, another bike
  type's 0.75), each unpaved kilometre +0.8 for gravel, +0.6 for MTB and -1.5 for road (`UNPAVED_KM_VALUE`), each
  extra kilometre -0.1, and popularity +0.25: it decides a tie and never outvotes a highlight. Which variant
  each stretch gets is settled over the whole loop at once (a small dynamic programme), and the lines can only
  be swapped at a stop where they meet within 60 m, so the result can always be ridden. Garmin's surface
  comes from `withGarminSurface()` (one extra call per round); Komoot's from `_embedded.surfaces`.
- **Density is the quality measure, the athlete's own way of reading Komoot**: "hoe meer highlights in
  hetzelfde gebied, hoe enthousiaster mensen zijn; een enkele highlight zonder punten in de buurt is niet
  veel waard", with the Regte Heide near Goirle as the example (several highlights within 500 m of each
  other). `markDensity()` counts per pool highlight the others within 500 m (`close`) and 1.5 km
  (`around`), by distinct name; `densityWeight()` turns that into a weight from 0.25 (alone) via 1 (two
  close neighbours) to 1.5, with a neighbour beyond 500 m counting a tenth (at a quarter, nobody within 500 m but
  twelve within 1.5 km weighed 1.22, next to 1.42 in the middle of the Regte Heide). It multiplies every highlight
  in `highlightValue()` (stretch comparison, detours) and in the ranking (`quality` per 10 km, which replaced
  the plain count as the sort key). The AI sees `N close` per candidate, two extra per direction are offered
  for being dense (2+ close), and the card shows "In clusters: N% of them lie with 2 or more others within
  500 m" (from `close` stored on each `RouteHighlight`). A 1.5 km radius was tried first and told little:
  around Tilburg two thirds of all highlights had three or more neighbours that far out.
  Komoot does publish an enthusiasm figure per highlight (`/v007/highlights/{id}/recommenders/` →
  `rating.recommendations`, e.g. 180 for a famous river route), but it costs a request per highlight and is
  not used.
- **`addDetours()`**: once the distance fits, highlights up to 1.5 km off the line are added as stops (best
  value per added kilometre, clusters first, at most 8) and the loop is routed again. The loop is first
  fitted to 88% of the asked distance (`FIT_AIM`) to leave room, and may grow to 110%.
- **Out-and-back is the main defect, and it is measured** (`sticksOf()`, `retracing()`). A real route rode
  6 km to a sculpture and the same 6 km back. A stop beyond more than 400 m of road ridden twice is taken
  out and not offered again, unless what lies beyond is at least four times as long (3 km to a 15 km round
  is an approach, not a spur). There is no roundness penalty any more: it made circles, and the athlete's own
  gravel rides are narrow (0.10-0.32). Road ridden twice (`doubledKm()`: stretches over 500 m, outside the
  first and last 2 km) counts in the fitting, the detours and the ranking.
- **Stubs are cut from every line as it leaves a router** (`cutStubs()`, before the comparison). A line must
  pass every stop exactly, and a point highlight often lies beside the road, so both engines rode into the
  lane, turned and came back: five of those (180-330 m each way) in one 49 km loop, all at chosen point
  highlights, which the athlete called "af en toe en weg in en dan weer terug". `retracing()` never saw them
  (it starts at 400 m). Any in-and-back of 40 m-5 km each way is removed (`STUB_MAX_M`), as long as all of
  them together are at most a quarter of the line; the highlight at its tip then usually stops counting as
  passed, which is honest.
  The joined line from `crossReference()` is cut again: where Garmin's stretch arrives along the road Komoot's
  next stretch leaves by, the join itself turns on the spot. Longer dead ends: `retracing()` blames every stop
  on the excursion (`fromM` to `backToM`), not only one at the turn (a real one rode 1.2 km into a dead end
  with two stops along it and none at the end), and `fitLoop()` only keeps a loop with a dead end when no
  round produced one without (it adds `targetKm` to such a loop's cost; before that the dead-end version won
  on distance after its stop had been taken out).
  What remains of "ridden twice" is mostly the road out of the start and back in.
- **A loop stays in its own directions** (`home` in `fitLoop()`: the chosen stops' compass sectors, one to
  either side included). Without it every replaced stop came from the densest area, and three routes that
  set out north, east and south-west all ended up on the same heath.

**One generation (`runGeneration()` in `route.service.ts`) produces two kinds of route:**

- **Highlight routes** (`source: 'ai'`, or `'highlights'` when code chose the stops; as many as asked, 1-10).
  Code fetches the Highlights around the start and gives the AI at most 11 per compass direction, each with
  its distance from the start and how many others lie within 500 m. The AI only chooses *which highlights* each route
  visits. Code then orders them into the shortest loop (`orderLoop()`), routes and cross-references it, fits
  the distance (`fitLoop()`: drop, add or swap one stop per step, at most 6 routing rounds, accepted within
  10%) and adds the detours. Three loops are fitted at a time (`FIT_CONCURRENCY`): three in a row took over a
  minute. The AI is asked for one route more than wanted (`EXTRA_ROUTES`) and the weakest is dropped.
- **Garmin popular loops** (`source: 'garmin'`, the best 2). Garmin's own round-trip suggestions, asked in all
  four directions (up to 12), filtered to within 20% of the distance, no AI involved. For gravel and MTB a
  loop is only shown when enough of it is unpaved (`MIN_UNPAVED_SHARE`: 25% / 35%); around the athlete's
  home none of them is, and that is the honest result.

Both are then measured the same way: `highlightsAlong()` counts **every** highlight of the pool the finished
line really passes (60 m for a point; a segment must be followed, not crossed: its middle within 50 m), not
only the chosen ones. It was 120 / 80 m, and the map showed dots up to 107 m off the line as passed.
The sort order is that count per kilometre, marked down for missing the distance, for a surface that does
not suit the bike type (`surfaceFit()`) and for road ridden twice.

**The AI decides, code computes** (the same split as the training plan). The AI is never asked for geometry:
not the order of stops, not a distance, not a coordinate. It gets precomputed distances and directions and
returns ids. Two calls per generation:

1. **Select** (`prompts/routes/system.md` + `request.md`): the sets of highlight ids. Temperature 0.7,
   because the athlete presses this to see something new. `ALREADY USED` lists the highlights of earlier
   batches and saved routes, so a second press discovers something else. Each model with a successor gets
   30 s (`stepMs`), not the plan's 90: someone is watching. **This call must never fail silently.** On the
   athlete's first real request the chosen model timed out, the next was overloaded and the last answered
   `"highlightIds": [[id 123], ...]`, which is not JSON; the result after 173 s was Garmin's loops only, the
   one kind of route the planner exists to improve on. So: ids are listed as a bare number at the start of a
   line (the `[id N]` notation was what the small model copied), `generateJson()` takes a `repair` for that
   exact shape, a failed call is retried once on the fastest model, and when that fails too
   `fallbackPicks()` chooses the stops in code (densest pairs of neighbouring directions).
2. **Name and describe** (`describe-system.md` + `describe-request.md`), last, from what each finished line
   really passes. The first version let the select call name its own picks, and a route named after a dike
   kept the name after the distance fitting had dropped the dike. This call is `quickMs: 25s` on the last
   model of the chain (`generateJson()`); when it fails, `fallbackNaming()` writes the names in code. A real
   run waited 56 s on it with an overloaded model before that budget existed. The answer is matched by
   number however the model wrote it (`1`, `"1"`, `"ROUTE 1"`), else by order. **Every name is checked
   against its own route** (`borrowed()` in `nameDrafts()`): one call names all routes, and the athlete got a
   loop to the north named after the Kampina, a heath only the eastern route's list mentioned. A word that
   stands in another route's highlights and not in this route's own means that route is asked about again,
   alone, and gets the computed name when that fails too.

`generateJson()` in `gemini.service.ts` is the generic "one JSON answer" helper these use. It does not write
`gemini_last_model`: that setting describes the plan, and the header reads it. It parses loosely (a code
fence or a sentence around the object) and logs an answer it cannot parse.

**Adventure mode** (`adventure` on the request, a checkbox in the form): for an athlete who knows the roads
around home and wants the planner to leave them. `ridden.service.ts` fetches the GPS track of every stored
outdoor ride from Garmin (`GET /activity-service/activity/{id}/details`, `geoPolylineDTO.polyline`; once per
ride, thinned to 40 m, kept in `activity_track`; a ride without GPS is stored empty so it is asked for once)
and lays them, plus the saved routes, on a 40 m grid around the start (`buildRiddenIndex()`): "how many rides
came past here". With the mode on that index steers at every point where a line is chosen: candidates never
ridden past are offered first and marked `new` / `ridden Nx` for the AI (the `ADVENTURE` line in the request,
explained in `system.md`), a known kilometre costs `FAMILIAR_KM_COST` of a highlight in the stretch
comparison and in the detours (scaled by `familiarity()`: once 0.6, twice 0.8, three times 1), a known
highlight is worth `KNOWN_STOP_VALUE` (0.4) of a new one, and a route that is all known road ranks at half.
Every route stores `newShare`, shown as "New to you: 62% of the roads"; that figure appears with the mode off
too, as soon as tracks are stored, but **tracks are only fetched in adventure mode** (55 calls the first
time, about 25 s). Tracks never reach the AI and never leave the machine: the prompt carries `new` or
`ridden 4x` per highlight, nothing else. Without any ridden line near the start the generation carries on
and says so (`notice` in the response).

**Same road twice, the athlete's rule** (`doubledKm()`): "je mag prima ergens heen en weer gaan, gewoon niet
terug over exact hetzelfde pad". A parallel path 100 m away is fine, and so is a narrow loop out along a
highlight path and back along another; turning on the spot and riding back over the same road are not. So
what is measured is road ridden twice (within 25 m), beyond 500 m at a time (`SAME_ROAD_OK_M`) and outside
the first and last 2 km from the start (`HOME_ROAD_KM`, leaving home and coming back by the same street). It
costs 2 km per km in the fitting (`RETRACE_COST`), detours may not add any (a detour round that does is
halved and tried again), and it marks a route down in the ranking. A roundness rule that used to stand in
for it was removed: it made circles (0.23-0.38 round against 0.10-0.32 for the athlete's own gravel rides)
and penalised exactly the narrow loops the athlete likes.

**Shape.** Measured against the athlete's own last three gravel rides (`activity_track`): reach (farthest
point / length) 0.23-0.27, roundness 0.10-0.32, wiggle (ridden / straight over 2 km) 1.30-1.48, 5.5-7 turns
per 10 km. The planner's loops were as far-reaching but rounder and straighter, so `TURNAROUND_SHARE` went
0.23 → 0.19, `REACH_SHARE` 0.32 → 0.28, the base loop is fitted to 88% of the distance (`FIT_AIM`) and up to
8 turn-offs fill the rest (`DETOUR_MAX`). Re-measure with the athlete's tracks before retuning.

**Gravel means unpaved.** The athlete's own gravel rides are 43-55% unpaved by Garmin's count (the debug
probe measures it: `/api/debug/garmin-routing?type=gravel`, "own rides"); the first gravel routes were
60-85% paved ("je rijdt toch gravel om niet grootste deel paved te hebben?"). Three levers:
- a third line per stretch: Komoot's mountain bike profile next to its gravel one (`komootRough` on the
  tilt; on one test line mtb_easy was 14% unpaved, mtb 82%), and `crossReference()` takes any number of
  lines; an unpaved kilometre is worth 0.8 of a highlight for gravel (`UNPAVED_KM_VALUE`);
- the stops: between canal paths and village sights no profile finds gravel. `looksUnpaved()` marks a
  highlight by its name (`UNPAVED_WORDS`: zandpad, onverhard, gravel, heide, singletrack, ...; not "fietspad")
  or its gravel/MTB recommenders, the AI sees an `unpaved` column and is told to build on those, and the
  fitting prefers them;
- one spare route is built (`EXTRA_ROUTES`) and the weakest by the ranking dropped; `WANTED_UNPAVED_SHARE`
  for gravel is 0.5, the athlete's own level.
Komoot can tell a highlight's surface category only with a request per highlight (`/v007/highlights/{id}`).

**Rework one route** (`POST /api/routes/:id/rework { adjust, adventure }`, "Rework this route" on the card):
More unpaved / More paved / More highlights / Shorter / Longer. Each is a `Tilt` (`tiltFor()`): Komoot's
profile one step rougher or smoother, Garmin's course type with it, the value of an unpaved kilometre, the
detour budget and reach, the distance. The route's shape is held by anchors on its own line (`anchorsOn()`,
one per ~7 km, negative ids) and the new knobs choose the roads between them; `fitAnchors()` scales them
about the start until the distance fits. More highlights also keeps the stops the route was built around
and fits a shorter base so the extra comes from turn-offs, with a second round of them. Longer and Shorter use
the generation's own `fitLoop()` from the route's chosen stops (scaling anchors made "longer" 55 km for 63 and
lost half the highlights; now 63.0 for 63 with more). The first version rebuilt from the one or two
chosen highlights alone and turned a 52 km loop into a different 31 km one. A suggestion is replaced in
place; a saved route stays and the new version joins the suggestions. One naming call per rework.

**Custom rework** (`adjust: 'custom'`, `wish` ≤ 200 chars, the last block of the Rework dialog): the AI reads the
wish (`prompts/routes/rework-system.md`, `interpretWish()`) and answers only in the knobs the planner has: a
`change` (unpaved / paved / highlights / none), a `distanceKm`, highlight ids to `include` and to `avoid`, and a
one-sentence `summary` the toast shows, which says plainly what it cannot do (traffic, for one). Code checks every
id and number. Avoided highlights leave the pool, anchors near them go; included ones become stops, and a wish
that adds places or changes the distance is refitted like a generated loop (`fitLoop()`), with the anchor path
as a second opinion when that rides road twice. Tested: "via de Regte Heide in plaats van langs het kanaal",
"rond de 40 km en meer bos". The prompt tells the AI to avoid every highlight of the area a "via X instead of Y"
wish leaves: the first answer avoided two and the route rode both areas.

**Distance is settled last** (`settleDistance()`): a finished loop outside 95-108% of the asked distance is held
by anchors on its own line plus every highlight stop and scaled about the start (`fitAnchors()`, aiming within
5%: stopping inside the fitting's 10% left road routes at 51-58 km for 60, all short); the new line is only
taken when it is closer, rides no more road twice and keeps 85% of the highlights. When that fails on a short
loop, a second round of turn-offs reaching 2.5 km fills it. Without any of it a quality test came back with
44.6 km for 50.

**A rougher second try** (`roughen()`): a gravel or mtb loop under 80% of `WANTED_UNPAVED_SHARE` is drawn again
with the "more unpaved" knobs (`routerFor(tiltFor(type, 'unpaved'))`, anchors plus its highlight stops) and the
result taken when it gains 6+ points of unpaved, rides no more road twice, keeps 75% of the highlights and fits
the distance. Also after a rework, except More paved. Measured gains: 24 → 34%, 38 → 51%, 40 → 53%. A loop
heading north from Tilburg towards the Loonse en Drunense Duinen stays around 30% (the way out is town and
towpath); the ranking puts it last. `fitAnchors()` also drops anchors that pin the line to a road ridden twice
and routes again (a "more unpaved" rework had 4.1 km twice before that).

**Quality check** (scratch scripts, not in the repo): per route distance against target, unpaved share, highlights
and clustering, stubs (in and back within 20 m), road twice by the rule above, dots more than 60 m off the line,
and reach / roundness / wiggle against the athlete's own tracks. On 28 Nov 2026 a gravel batch from home measured
0 stubs, 0 road twice, 0 dots off the line, 44-53 km for 50, 30-56% unpaved, wiggle 1.29-1.45 (athlete 1.30-1.48).

**Editing a saved route by hand** ("Edit" on a saved route's card; suggestions have "Rework" instead): the map
goes into edit mode, the line can be grabbed anywhere and dropped on another road (`RouteMap.vue` `startDrag()`,
a dashed guide while dragging), and a drop within 22 px of a ring snaps to that highlight. The rings are the
Komoot highlights within 2.5 km that the route does not pass (`GET /api/routes/:id/nearby`, densest first, at
most 150): the athlete steers by them. Panning or zooming while editing adds the highlights of the view too
(`?lat&lng&radiusKm`, `highlightsInView()`, a circle to the view's corner, at most 15 km; a view inside one already
loaded is not asked again, at most 600 rings), so a line dragged far from where it was still has landmarks. **It works like Garmin's course editor: the line hangs on via points.**
Every route stores `waypoints` (its chosen stops and turn-offs, merged under 300 m, gaps over 3 km filled with
points on the line: `viaPointsOn()`), shown as white handles while editing. **Stored points are never merged,
filtered or re-sorted afterwards** (`routeWaypoints()` only fills gaps over 3 km, cached per route): a merge once
swallowed a point just dropped. They are placed on the line in their stored order by a forward search
(`placeVias()`, `nearestFrom()`), the same way for the handles and in the reshape, so on a road ridden out and back
a handle on the way home is not taken for one on the way out. `GET /api/routes` returns `editHistory` per saved
route, so a reload shows Undo / Redo right. `POST /api/routes/:id/reshape` takes `{ from, to }` (the line grabbed between two via points: a new one
at `to`) or `{ moveIndex, to }` (a handle moved), and routes only from the previous via point through `to` to the
next one (Komoot's profile for the type, Garmin as fallback); the rest of the line stays exactly. A first version
rerouted a fixed 1.5 km either side of the grab, which ended mid-road and rode back along it; with 6 km between
via points one drag rerouted 9 km and lost six highlights, hence `VIA_MAX_GAP_M` 3 km. U-turns where the new
stretch meets the old line (tip within 150 m of a join, `JOIN_TURN_M`) are cut; one at `to` itself stays, and so does one the line already
had (an earlier drop on a dead end looks the same at its join). Climbing is the whole old line against the whole
new one, both as stored. Send to Garmin and delete answer 409 while that route's reshape runs. Both routers respect one-way streets. While dragging, the map shows what will change (`RouteMap.vue` `dragSpan()`, placing
the vias by the same forward search): the stretch between the two neighbouring vias greyed, a dashed elastic from
one through the pointer to the other, the point turning amber over a ring. It stays after release until the new
line is drawn. A hollow handle follows the pointer along the line ("grab here"), and km labels are hidden while
editing: they looked like handles and covered them. Distance, climbing, surface
(kept part at the old mix plus the new stretch) and the highlights passed are measured again; name and
description stay; a Garmin course link is dropped (that course is now the old version, and the toast says so).
Undo and redo per route (`POST /api/routes/:id/undo-edit` / `redo-edit`, two buttons top left on the map, and
Ctrl+Z / Ctrl+Y or Ctrl+Shift+Z outside text fields; up to 50 steps; a new edit clears redo). In memory, lost on
restart, dropped when the route is sent to Garmin: undoing then would put back the old course link and orphan
the new course. The view stays put
while editing.

**Reverse** ("Reverse" on the map while editing, `reverseRoute()`): never the line turned back to front, which
would ride one-way streets and one-way turns against the traffic. The line is routed again from its end through
its via points in reverse order (`routeStretch()`, Komoot's profile, Garmin as fallback), so it keeps every road
the other way round where that is legal and takes the legal way where it is not. `changedKm` (sampled every 50 m,
25 m from the old line) goes in the toast, climbing swaps up and down plus the measured difference, highlights
and their km are measured again, `router` / `garminShare` follow whoever drew the new line (a `RouteLineUpdate`
may carry them; undo restores them). In-and-backs the reverse made are cut, ones the route already had stay (the
athlete's own), and a line that came back without altitude takes the old line's. Name and description stay as they
were, also when the description tells the old direction. Same lock, same history and the same dropped Garmin link
as a reshape.

**Failures are said, not swallowed.** A generation collects notices (`addNotice()`, shown under the form with a
warning icon): Garmin not reached or stopping mid-run (Komoot drew alone), Komoot routing giving up (Garmin drew
alone), all of Garmin's round trips failing, adventure mode with nothing to go by. On the map a warning appears
under the layer toggles when Garmin's popularity tiles fail (3 errors and no tile loaded) or Komoot's highlights
cannot be loaded while editing (`nearbyFailed`). Before this, each of these just left the map or the list
quietly emptier.

**Map controls**: Map / Cycling, then Highlights (dots and rings, can be in the way), Km (on by default: every
kilometre when zoomed in, thinned to 2 / 5 / 10 / 20 so labels stay 44 px apart, redrawn on zoom) and Popularity. The start is a dark pin with a white flag: as a blue dot it read
as one more route point. Highlights are amber badges with a white rim (a star on the ones the route was built
around, a plain dot on the ones it passes; the editing rings amber too): as small blue dots they had the route's
own colour and the athlete could not pick them out. Amber is a map overlay colour here, like the route's blue,
and the card's list marks the built-around highlights in the same amber.

**Effort** (`routeEffort()`, on read with the riding time): the route's riding time against the athlete's
rides of the last 90 days: easy ≤ 0.75 × their median ride, moderate ≤ 1.15 ×, hard up to their longest,
very hard beyond. The time already carries surface and climbing, and what someone has ridden lately is
what they can ride. Shown as a pill at the top of the card (zone ramp, rim and faint wash; the athlete asked for a clear pill, and "AI route" went, since they all are) with the comparison spelled out.
**Effort as a choice** (the Effort row under Distance): a level is a riding time, so at the athlete's pace for
the bike type it is a distance. `effortScale()` (in `GET /api/routes`) gives per type the minutes per km (2 m of
climbing per km assumed) and per level a target distance (easy 60% of a typical ride, moderate 95%, hard halfway
to the longest, very hard 15% beyond it, in 5 km steps) and the band's upper bound. Picking a level sets the
distance and is remembered with the form (`effort` in `route_prefs.form`); another bike type moves the distance
to that level's for the type; a distance set by hand outside the level's band puts it back to **Any** (no
preference, the default), so the two can never disagree. The hint under it names the level the distance falls in either way.

**Every test generation spends the athlete's AI quota** (two calls each). A dozen in one afternoon used up
the free-tier quota of both the chosen model and Accurate, which the training plan shares.

**Where the data comes from. None of it is a documented API.**

| What | Source | Verified |
|---|---|---|
| Highlights | `api.komoot.de/v006/user_highlights/` (point + radius, `sport` filter, 100 per page, in Komoot's own popularity order) | live, no login |
| Popularity routing through points | `POST course-service/course/route/v2?routeType=POPULARITY&courseType=` | on connectapi, 28 Nov 2026 |
| Garmin round trips | `GET course-service/course/roundTripRoutes/multiple` (directions north/east/south/west) | on connectapi, 28 Nov 2026 |
| Altitude | `POST course-service/course/elevation` | on connectapi, 28 Nov 2026 |
| Unpaved sections of any line | `POST course-service/course/onroute-features` → `unpavedSections.unpavedCourseSections[{ startDistance, endDistance }]` in metres along the line, `unpavedPercentage` 0-100 | on connectapi, 28 Nov 2026 |
| Routing by bike type, with surface per stretch | `www.komoot.com/api/routing/tour?_embedded=coordinates,surfaces` (racebike / mtb_easy / mtb); `surfaces.items[{ from, to, element }]` over coordinate indices | live, no login |
| Place search | `photon.komoot.io` | live, public |
| Popularity heatmap tiles | `gcx.garmin.com/maptile/popular-routes/{TYPE}/{z}/{x}/{y}.png` (z8-16) | live, no login |

Garmin's course types are `ROAD_CYCLING`, `GRAVEL_BIKING` (not `GRAVEL_CYCLING`, which is a 404) and
`MOUNTAIN_BIKING`. Komoot calls gravel `mtb_easy`.

**The Garmin routing paths were read from the Garmin Connect web app (`connect.garmin.com/gc-api/...`, cookie
+ CSRF token). Velomate calls the same paths on `connectapi.garmin.com` with its bearer token, like every
other Garmin call; confirmed there on 28 Nov 2026 with `GET /api/debug/garmin-routing` (`?type=` picks the
bike type).** They remain undocumented, so every one has a way out: a failed Garmin routing call leaves the
rest of that generation to Komoot alone, a failed Komoot call to Garmin alone, failed round trips mean
highlight routes only, and each route records its `router` (`'garmin'`, `'komoot'` or `'mixed'`) and
`garminShare`. **An answer without a line is not a failure**: Garmin has no way through those stops for that
bike type (a sand track, for a road bike), Komoot draws that round alone and Garmin stays in for the next.
Treating it as a failure switched a whole road generation to Komoot. `createGarminCourse()` (Send to Garmin)
is still unconfirmed (the probe creates nothing): it posts the course object in the shape the web app holds
one, and falls back to Garmin's GPX import when that is refused.

**Rules that are easy to regress:**

- `TURNAROUND_SHARE` (0.19) and `REACH_SHARE` (0.28) are tuned together (they were 0.23 / 0.32). At 0.28 the AI's sets came out half
  as long again as asked and the fitting dropped most of what it had chosen.
- Candidates are picked **per compass direction**. Komoot's order is popularity, so an overall top-N is one
  famous dike and every route heads the same way.
- Popularity may decide a tie between the two engines, never more. Raising `POPULAR_BONUS` towards 1
  brings back the efficient road.
- A gravel or MTB route is judged on its unpaved share everywhere it is judged: the stretch comparison, the
  detours, Garmin's loops, the ranking. "Popular with gravel riders" is asphalt around here.
- The same castle is often a highlight twice (road riders, touring riders). `highlightsAlong()` counts a
  name once per two kilometres; without that popular spots inflated the count.
- Komoot's surface names are prefixed per profile (`sb#asphalt`, but `sm#nature` for the MTB profile). Parsed
  with a generic prefix strip; a hardcoded `sb#` left every MTB route without a surface.
- Riding time is the athlete's own pace on rides of that bike type (3+ stored rides) turned into a paved
  speed, else a typical 25 / 24 / 20 km/h on asphalt, slowed per surface (`SURFACE_PACE`, unpaved about 0.84)
  plus a minute per 15 m of climbing. Computed on read (`withEstimates()`), with the route's effort against
  the athlete's rides of the last 90 days. Never Komoot's estimate: Garmin-routed lines have none.
- Suggestions are replaced by the next batch in one transaction; saved routes are never touched. A route
  with a Garmin course is not sent twice (only the athlete can delete a course).
- Requests to Komoot carry coordinates and nothing else; the AI prompt carries highlight names and
  distances, never the start's coordinates or label.

**Route cards** have their main action filled and full width on its own row (Save on a suggestion, Edit / Done on
a saved route), above Rework, Send to Garmin, GPX and delete: the athlete asked for it, a deliberate exception to
"one filled button per screen". Delete is on saved routes only: a suggestion is replaced by the next batch anyway, and a
removed one would no longer count as already used.

**Frontend.** `AppHeader` has a labelled pill to the planner ("Route planner", accent edge; on the planner
"Dashboard" with a back arrow), a circle again below 480px. As one more icon beside the two dialog buttons
the athlete did not notice it. The header's three dialogs
live in `DashboardView`, so the planner sends the athlete to `/?dialog=profile|preferences|settings`, which
the dashboard opens once and drops from the address. The map is Leaflet (`RouteMap.vue`):

- **Path colours are CSS classes, never Leaflet options.** An option becomes an SVG attribute, where `var()`
  does not work. Overlay colours (`--rp-line`, `--rp-casing`) follow the *map*, not the theme: the Cycling
  map is light in every theme.
- The standard map is OpenStreetMap's own tiles, darkened with a CSS filter in dark themes
  (`.rp-tiles-dark`). CARTO's keyless dark tiles answered "API key required" during the build.
- Popup content is built as DOM nodes: highlight names come from Komoot and are not markup.
- Below 1024px (the dashboard's own breakpoint) it is one column and the page scrolls; above it the panel
  scrolls inside its card and the map fills the rest.
- **Dragging is pointer events on the line and handle elements** (`pointerdown` on `getElement()`, then
  `pointermove`/`pointerup` on the window, `touch-action: none`), not Leaflet's mouse events: on a phone those
  only fire after the finger lifts, so a drag never started, and a long press reached the map as a right-click,
  which sets the start. The right-click start is off while editing and on touch screens (`COARSE`), which also
  get a 32 px grab line, 36 px handle targets and a wider snap. A map narrower than 640 px (a **container query**
  on `.rp-map`, so a narrow map column on a wide screen counts too): layer buttons wrap from the right and let
  touches through between them, undo / redo / Reverse / Done sit bottom left above the hint, the hint is a bar clear
  of the zoom buttons, warnings above those. A drag still going when the map unmounts is ended first (`endDrag`).
- `ElevationProfile.vue` never scales its axis below 80 m: a polder loop with 40 m of climbing would
  otherwise be drawn like a mountain stage. Hovering it marks the point on the map.

---

## Electron desktop shell

`electron-main.js` (repo root, CommonJS, guarded by `if (process.type !== 'browser') return` since Windows launches it twice):
- Single-instance lock (`requestSingleInstanceLock`) — second launch just focuses the existing window
- Default window 1400x1180, clamped to screen.getPrimaryDisplay().workAreaSize so it never opens taller than the display. Height was raised from 900 to 1040 when the daily check-in moved into the training card (at 900 the plan card opened already scrolled), then to 1180 for the premium redesign's roomier spacing and labelled callouts.
- Frameless window on Windows (custom `TitleBar.vue` + IPC `window:minimize/toggle-maximize/close`), native title bar (`hiddenInset`) on macOS. The title bar is 56px (`--titlebar-h`) and hosts the app header (see "App header")
- Runs the Express backend **in-process**: `require('./backend/dist/server.js')`. Packaged builds pick a free port dynamically (`findFreePort()`) and set `LOG_DIR` to `app.getPath('userData')/logs`; dev mode uses the fixed port 2012
- Waits for `GET /api/status` to respond (`waitForHttp()`) before loading the window
- `dialog.showErrorBox()` on startup failure — a packaged app has no console, so a silent failure would otherwise just vanish

### Auto-update (electron-updater, GitHub Releases)
Only active when `app.isPackaged` (never in dev):
- `autoDownload = true`, `autoInstallOnAppQuit = true`
- Checks on startup, then every `UPDATE_CHECK_INTERVAL_MS` (4h)
- `update-available` → IPC `update:status {state:'downloading', version}`; `update-downloaded` → `{state:'ready', version}`
- Frontend: `useUpdater()` composable holds the shared status; `UpdateBanner.vue` renders it and calls `restartAndInstallUpdate()` → IPC `update:restart-and-install` → `autoUpdater.quitAndInstall()`
- **On-demand check**: `checkNow()` → `ipcMain.handle('update:check')`, surfaced as a button in Preferences so the user need not wait out the 4h interval. It **returns a result** rather than only firing events, because "no update available" fires no event at all and a button that silently does nothing is worse than no button. The handler is registered even when `app.isPackaged` is false — it answers `{ supported: false }` so the renderer can say so honestly instead of interpreting a rejected invoke.
- Update feed = GitHub Releases of `t0r3x/Velomate` (`electron-builder.yml`'s `publish` block) — same place `npm run electron:publish` uploads installers to

### Build/publish
```bash
npm run electron:build     # electron-builder --publish never  → dist-electron/, local testing only
npm run electron:publish   # electron-builder --publish always → uploads a GitHub Release (needs GH_TOKEN, repo scope)
```
Bump `version` in root `package.json` before every publish — it's both the release tag and what electron-updater compares against installed versions. `sign: false` on Windows — installer is unsigned, users will see a SmartScreen warning.

---

## Important gotchas

1. **DB location moved out of `backend/data/`** for packaged Electron builds — it now lives in the OS user-data dir (`%APPDATA%\velomate\velomate.db` / `~/.velomate/velomate.db`), overridable via `VELOMATE_DB_PATH`. Docker/dev still default to `backend/data/velomate.db`.
2. **No first-plan auto-generation** — `runGeminiAutoCheck()` never creates the first plan; only user action (or `/api/training/resume`) does.
3. **Gemini response truncation** — always join all parts: `parts.map(p => p.text ?? '').join('')`; also handled via the shrinking `ACTIVITY_WINDOWS` retry.
4. **`classifyExecution()` no longer exists** — completion matching is now binary/date-based; all quality scoring (0-100 + note) comes from the AI in the same call that regenerates the plan. Don't look for rule-based Sprint/Threshold/LongRide thresholds in `gemini.service.ts`.
5. **`perceivedExertion`/`feelingAfterExercise`** are excluded from the bulk-upsert `ON CONFLICT` update in `database.service.ts` — never overwritten by a routine activity sync. They have exactly two writers: `fetchAndStoreRecentFeedback()` (pulling what the athlete entered on the watch) and `POST /api/activities/:id/feedback` (what they entered in Velomate).
6. **Ride feedback is written to Garmin before it is written locally.** RPE and feeling normally originate on the watch and are read back from Garmin, so a value stored only in Velomate would diverge the moment the athlete opens Garmin Connect. `pushActivityFeedback()` PUTs `{ activityId, summaryDTO: { directWorkoutRpe, directWorkoutFeel } }` to `/activity-service/activity/{id}` — a partial body, the same mechanism the client library uses for `renameActivity` — and `updateActivityFeedback()` only runs once that succeeded. A failed write leaves both sides untouched and the UI keeps its editor open. Do not reorder these: a local-first write would silently create two different answers to "how did that ride feel", and the AI reads the local one.
7. **Entering a rating is a planning signal, not metadata.** It triggers the same non-blocking regeneration a newly completed ride does — reacting to how the athlete actually feels is the product, so a rating that changed nothing would be the bug. Honours `instant_score_on_new_activity` for athletes who would rather save the API call.
8. **`getStoredRecommendation()` can return null** even right after a write (JSON parse failure or race). Always use optional chaining: `updated?.weeklyPlan`.
9. **Preferred days plural key** — `preferred_long_ride_days` (comma-separated). Legacy `preferred_long_ride_day` is read as fallback but never written.
10. **UI language** — always English only. Variable names, DB keys, logs can be Dutch/English but all user-visible text must be English.
11. **AI branding is mostly, not entirely, "AI"-only** — component names, most copy, and toasts say "AI" (`AiPlanCard.vue`, "Add AI API key"). But `SettingsPanel.vue` still names "Google Gemini" explicitly in a couple of spots (header, key-help text, disconnect toast) since that's the actual product the user needs an API key from. Internal names (`gemini_api_key`, `getGeminiKeyStatus`, etc.) keep "gemini" throughout — this is intentional, not a bug to "fix" by blanket-replacing "Gemini" with "AI".
12. **`config.json` is still alive** — `profile.service.ts` reads/writes it as a legacy fallback; `POST /api/profile` keeps it in sync "for backward compat". Don't remove it without checking `getActiveProfile()`'s DB → config.json → defaults fallback chain in `server.ts`.
13. **`setupComplete` comes from DB**, loaded via the settings store (`GET /api/settings/gemini-key` → `data.setupComplete`). Do not use localStorage.
14. **WAL mode** — SQLite is opened with `db.pragma('journal_mode = WAL')` for better concurrent reads.
15. **`GET /api/debug/raw-activity`** and **`GET /api/debug/garmin-hr-data`** are diagnostic-only endpoints (discovering Garmin's RPE/feeling field names, and real LTHR/zone-boundary field names, respectively) — don't treat them as public API surface.
16. **Backend port is 2012**, not 3001 — legacy docs/scripts referencing 3001 are stale. It binds **127.0.0.1 by default**: no API route is authenticated, so an all-interfaces bind would expose ride history, the debug endpoints, the AI key and Garmin workout upload to anyone on the same network. Electron and the Vite dev proxy both target 127.0.0.1 explicitly. Set `BIND_HOST=0.0.0.0` to opt in to remote access — `docker-compose.yml` does, since a container that binds loopback is unreachable through a published port.
17. **Free training mode swaps the card, it does not migrate the data** — `recommendation` and `free_suggestion` coexist. Never "clean up" one while the other is active; that is what makes toggling back lossless.
18. **`gemini_model` is user-controlled free text that lands in a URL** — always go through `getGeminiModel()` to read it and `normalizeModelId()`/`isValidModelId()` to write it. See "AI model selection".
19. **The shared prompt blocks are literally shared** — editing `WORKOUT_TYPE_GUIDELINES`, `CALIBRATION_GUIDELINES`, `SCORING_RUBRIC` or `ACTIVITY_DATA_NOTES` (the files in `prompts/shared/`) changes coaching behaviour in **both** modes. That is intentional; if a change should only apply to one mode, put it in that mode's own template. They are interpolated into both system instructions, so a change also invalidates the cached prefix for every user — correctness-neutral, but not free.
20. **Prompt rules must be evaluable from the prompt itself.** Two rules were asking the model to judge things it had never been given: stability condition (d) compared against an unseen previous assessment, and a progression rule keyed on `'easy'`/`'moderate'` rides — words quoted as if they were data fields, which no activity line carries. Both are now either supplied (`buildPreviousAssessmentBlock()`) or defined numerically ("no ride shows more than roughly 5 minutes of combined Z4+Z5 time"). When adding a rule, check that every term in it appears in the data the model actually receives.
21. **The prompt must not contradict itself.** `WORKOUT_TYPE_GUIDELINES` once allowed Sprint 4-8 / VO2Max 4-5 / Threshold 2-4 sets while the STRICT RULES capped them at 6 / 4 / 3, and `CALIBRATION_GUIDELINES` banned Tempo as "high intensity" for an aerobic-only athlete while the guidelines call it the step for when Z4 is too much — so an easy rider could never progress past LongRide. Set ranges now sit inside the caps, the STRUCTURE SHAPE line forbids a Recovery after the last interval, and Tempo is the permitted step up from an aerobic base. When you change one of these blocks, read the others for the same numbers.
22. **FREQUENCY and SPACING are plan-only STRICT RULES.** FREQUENCY keys on the rides-per-week average that `buildTrainingLoadBlock()` now states (it used to give only minutes — rule 20): match it, go below only for a recovery reason, above by at most one ride. It must stay **two-sided** — a max-only version ("at most avg + 1") made the model cut a 3-rides-a-week athlete to 2. SPACING forbids quality sessions (Tempo included) on consecutive days.
23. **The test harness (`npm test`, `backend/src/test/`) judges plans with `evaluator.ts`**, shown per athlete in `report.html`. A LongRide only counts as a long ride when it is ≥ max(60 min, 1.25 × the athlete's average ride) — the app has no easy-ride type, so every Z2 ride is labelled LongRide. It also checks Tempo count, back-to-back quality days and the FREQUENCY band, using the local date. `npm test -- --report-only` rebuilds the report from the stored JSONs without Gemini calls; athletes are spaced `TEST_ATHLETE_DELAY_MS` (15s) apart against the per-minute limit; failed athletes are listed with their error. A failed run deletes the previous JSONs first, so a quota failure leaves an empty report.
24. **`CALIBRATION_GUIDELINES` is two-sided, and the READINESS check is what keeps it that way.** It has swung both ways: first a "PROGRESSION GOAL" heading that added load whenever nothing looked wrong, then a rewrite with five ways to hold back, one conditional way forward, and "recovery signals are good" never defined — so the condition for progressing could never be shown to hold (rule 20). The Oct-Nov 2026 server logs show the result: twenty consecutive free-mode LongRides for a rested once-a-week rider. READINESS now lists the NOT READY conditions explicitly (check-in 1-2 in the last 3 days, rpe ≥ 8 / feeling ≤ 2 in the last 3 days, scores < 60 from doing *less*); everything else is READY and gets a real stimulus. A hard effort yesterday is deliberately **not** on that list: a first version included it, and in plan mode the model answered it with a Rest day after every session, cutting the 5-6 rides/week test athletes to 3-4. It is spacing (next session easy), not readiness. NOT READY lowers intensity first, then duration, and only reaches Rest on strong signals. The window **runs forward through the plan**: without that sentence the model rested today after a 2/5 check-in and put Threshold + Tempo on the next two days (READINESS only looked at today). FREQUENCY's "go below / above" now keys on READY / NOT READY instead of an undefined "signals are good". Also load-bearing: the **RIDE FREQUENCY** bullet (at ≤ 2 rides/week each ride arrives rested, and Z2-only is too small a dose — except for a purely aerobic history, which gets at most one Tempo/week), "maintain ≠ easy riding", and scores < 60 split by **direction** (rode less → ease off; rode harder at a fine rpe → pitched too easy). Free mode adds a WHAT-vs-WHEN split: a recent hard effort delays the next session via `coachNote`, it does not downgrade it. Don't add a back-off rule without checking the READY side still exists.
25. **`buildHrCalibrationLines()` flags zones that are set too low**, from the numbers: peak HR recorded > configured Max HR + 2, or a ride of 60+ min averaging above LTHR. With zones too low every ride looks like a Z4/Z5 effort, a recovery-minded prompt prescribes Z2 forever, and the athlete — riding by feel at rpe 5-7 — "fails" every Z2 ride and gets a low score that justifies the next Z2 ride. `ACTIVITY_DATA_NOTES` tells the model to trust rpe/feeling over zone minutes in that case and to say the profile needs re-checking; the line is empty when nothing is off.
26. **Prompt text is in `backend/src/prompts/*.md`, loaded by `prompts/loader.ts`.** `{{NAME}}` is the only syntax; `renderPrompt()` throws on a placeholder without a value *and* on a value without a placeholder, so a rename on one side fails at startup instead of silently dropping data from the prompt (the system instructions render at module load). Substitution is single-pass, so athlete-typed goals can never expand a placeholder. Files are normalised on read (BOM, CRLF → LF, one trailing newline) because Git on Windows checks them out as CRLF and the system instructions must be byte-identical everywhere. **tsc does not copy `.md`**: `npm run build` runs `scripts/copy-prompts.js` into `dist/prompts`, which Docker and the Electron package both ship as part of `dist/`. Dev and the test harness (tsx) read `src/prompts` directly. When the extraction was done, the request bodies for four scenarios (plan/free × full/bare) were compared byte for byte against the inline version and were identical — repeat that check after any change to the loader.
27. **The model fallback must never go back up the chain.** `getModelChain()` is custom → Accurate → Super fast and stops at Super fast; a Super fast selection has no fallback. The 90s budget (`FALLBACK_AFTER_MS`) applies only to a model that has a successor, so turning the switch off restores the old behaviour exactly (one model, 7-minute timeout, 4 attempts). When the fallback fires it is logged as `… failed (status: reason) — falling back to <model>`; the plan itself does not record which model made it.
28. **The Trend card is deliberately not the coach.** `utils/trainingLoad.ts` is computed client-side from the rides and never reaches a prompt; do not "reuse" its fitness/form numbers in the AI prompt without deciding that on purpose, because the point is an independent view the athlete can check the coach against. Its load is zone TRIMP from Garmin's zone split, so it is unaffected by the Velomate HR profile; changing that to profile zones would bring gotcha 25's miscalibration straight into the chart.
29. **`npx vue-tsc --noEmit` in `frontend/` checks nothing**: the root `tsconfig.json` has `"files": []` and only
    references `tsconfig.app.json` / `tsconfig.node.json`, so it passes on any code. So does the `vue-tsc` step of
    `npm run build`. Typecheck with `npx vue-tsc --noEmit -p tsconfig.app.json` (and `-p tsconfig.node.json`).
30. **Garmin's `virtual_ride` is cycling.** The activity filter matches `cycl` / `bik` and, explicitly, `virtual_ride`
    (Zwift and other virtual rides), which matches neither word; an indoor winter used to vanish entirely.
31. **`trySessionAuth()` is single-flight** (`authInFlight`). The status poll and the startup auto-check arrive
    together; with an expiring token both refreshed with the same refresh token, and when Garmin rotates it the
    loser wrote a stale token over the fresh one and reported the athlete logged out for two minutes.
32. **The route planner's Garmin routing is undocumented** (it answered on `connectapi` in Nov 2026) and its Komoot data is unofficial.
    Every call in `garmin-routes.service.ts` and `komoot.service.ts` must stay behind a fallback or a clear
    error; do not make the planner depend on one of them answering. See "Route planner".
33. **`better-sqlite3` is built for one runtime at a time.** `npm run dev`, `npm test` and any `tsx` script
    need `npm rebuild better-sqlite3` in `backend/`; Electron needs `npm run electron:rebuild` afterwards.
    Dev and packaged builds also share one database by default (`%APPDATA%\velomate\velomate.db`), so point
    `VELOMATE_DB_PATH` at a copy before experimenting.
