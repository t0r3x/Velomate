// Shared TypeScript types — mirrors backend/src/types.ts + API response shapes

export interface HeartRateZone {
  min: number
  max: number
}

export interface HrZones {
  z1: HeartRateZone
  z2: HeartRateZone
  z3: HeartRateZone
  z4: HeartRateZone
  z5: HeartRateZone
}

export interface UserHRProfile {
  maxHr: number
  lthr: number
  zones: HrZones
  hasCustomOverrides: boolean
  lastUpdated: string
  // Power. Stored apart from the HR profile (backend power.service.ts), attached to every
  // profile response. All optional: an athlete without a power meter has none of them.
  /** FTP in use, or null when not set. */
  ftp?: number | null
  /** 'garmin' follows Garmin's FTP on every sync; 'manual' was typed by the athlete. */
  ftpSource?: 'garmin' | 'manual' | null
  /** What Garmin last reported, even when overridden. */
  garminFtp?: number | null
  /** Best 20-minute power in the last 90 days, and the date of that ride. */
  best20Power?: number | null
  best20Date?: string | null
  /** 95% of best20Power. A suggestion only. */
  estimatedFtp?: number | null
  // Age (backend age.service.ts): from Garmin's birth date unless the athlete typed one.
  age?: number | null
  ageSource?: 'garmin' | 'manual' | null
  /** The age by Garmin's birth date, even when overridden. */
  garminAge?: number | null
}

// ── Plan types ────────────────────────────────────────────────────────────────

export type PlanEntryStatus =
  | 'planned'
  | 'completed'
  | 'completed-partial'
  | 'completed-mismatch'
  | 'skipped'
  | 'auto-skipped'

export type WorkoutType = 'Sprint' | 'VO2Max' | 'Threshold' | 'Tempo' | 'LongRide' | 'Rest'

export interface WorkoutStep {
  stepType: 'WarmUp' | 'Run' | 'Recovery' | 'Cooldown'
  durationSec: number
  zone: 'z1' | 'z2' | 'z3' | 'z4' | 'z5'
  label: string
}

export interface WorkoutStructure {
  totalMinutes: number
  steps: WorkoutStep[]
}

export interface PlanEntry {
  date: string
  type: string
  reason: string
  status: PlanEntryStatus
  structure?: WorkoutStructure | null
  executionScore?: number | null
  executionNote?: string | null
  /** Client-only: true when this entry was synthesized because the backend's
   *  weeklyPlan has no data for this date (not a real AI-planned rest day). */
  isPlaceholder?: boolean
  /** Client-only: true when a placeholder's date is before today — refreshing can
   *  never fill this in, since generation only ever plans forward, never retroactively. */
  isPastPlaceholder?: boolean
}

export interface LoadAssessment {
  fatigue: string
  weeklyLoadTrend: string
  insight: string
}

/** One future day whose workout type changed in the latest regeneration. */
export interface PlanChange {
  date: string
  from: string
  to:   string
}

/**
 * Set on an AI result when a fallback model answered instead of the one the athlete chose.
 * `used: 'none'` (routes only): no AI answered, the planner picked the highlights itself.
 */
export type AiFailReason = 'quota' | 'busy' | 'timeout' | 'refused' | 'unreachable' | 'cut-off' | 'empty' | 'unreadable' | 'unusable'
/** What went wrong before the answer, attempt by attempt (absent on results stored before it was recorded). */
export interface AiFallback { used: string; wanted: string; failed?: Array<{ model: string; reason: AiFailReason }> }

export interface Recommendation {
  workoutType: WorkoutType
  reason: string
  priority: string
  weeklyPlan: PlanEntry[]
  nextWeekFocus: string | null
  /** The model's explanation for why this plan differs from the previous one. */
  changeNote: string | null
  /** Computed server-side, never taken from the model — the authoritative list. */
  changedEntries: PlanChange[]
  loadAssessment: LoadAssessment
  generatedAt: string
  aiFallback?: AiFallback | null
  /** Made while the last Garmin sync had failed: when the rides were last fetched (null: never). */
  garminStale?: GarminStale | null
  stale?: boolean
  /** True when this response is the pre-regen data — a fresh AI read is running in the
   *  background and the frontend should poll for it (see pollForUpdate). */
  regenerating?: boolean
}

// ── Activity types ────────────────────────────────────────────────────────────

/**
 * Reported when reacting to new athlete input replaced a free-mode suggestion that was
 * already on the watch. The Garmin workout stays on their calendar, so only they can
 * clean it up — the UI has to say so.
 */
export interface ReplacedSyncedWorkout {
  type: string
  date: string
}

/** How the athlete said they felt on a given day — recorded without needing a ride. */
export interface DailyCheckin {
  date:      string
  feeling:   number   // 1 = exhausted … 5 = strong
  note:      string | null
  updatedAt: string
}

export interface Activity {
  activityId: string
  name: string
  type: string
  startTime: string
  distanceKm: number
  durationMinutes: number
  averageHr: number
  maxHr: number
  averagePower: number
  maxPower: number
  /** Power-meter rides only; null when the bike had none. */
  normPower?: number | null
  max20MinPower?: number | null
  /** Seconds per zone (Z1..Z5); null when Garmin had no zone split for the ride. */
  timeInZones?: number[] | null
  perceivedExertion?: number | null
  feelingAfterExercise?: number | null
  fetchedAt: string
}

export interface Analysis {
  totalCyclingRides: number
  maxRecordedHr: number
  estimatedMaxHr: number
  estimatedLthr: number
  averageRideDurationMinutes: number
  suggestedZones?: HrZones
  updatedAt: string
}

// ── Sync result ───────────────────────────────────────────────────────────────

export interface SyncedWorkout {
  name: string
  scheduledDate?: string
  scheduleError?: string
}

export interface SyncResult {
  workouts: SyncedWorkout[]
  usingFallback?: string[]
  scheduleErrors?: string[]
}

// ── API response variants ─────────────────────────────────────────────────────

export type RecState = 'not-configured' | 'no-plan' | 'loading' | 'loaded' | 'error' | 'paused'

/** The two halves of an explicit refresh, shared by both modes: Garmin sync, then the AI. */
export type RefreshStep = 'garmin' | 'ai'

/**
 * How an explicit refresh ended. 'unchanged' is a success — the AI looked again and kept
 * the same thing — and has to be said out loud, or it is indistinguishable from nothing
 * having happened. 'timeout' means still running when the poll gave up, not failed.
 */
export type RefreshOutcome = 'changed' | 'unchanged' | 'failed' | 'timeout' | 'cancelled'

export interface PausedResponse {
  paused: true
  pausedSince: string
  pauseReason?: string
}

/** Theme ids must match a `html[data-theme='…']` block in style.css. */
export type UiTheme = 'slate' | 'light' | 'midnight' | 'mintberry'

export interface TrendHidden {
  lines: ('fitness' | 'fatigue' | 'form')[]
  zones: number[]
  rows: ('feel' | 'plan')[]
}

/** How the Trend card is viewed (persisted): a preset range or a custom from/to, chart or table. */
export type TrendRange = '3m' | '6m' | '1y' | 'custom'
export interface TrendView {
  range: TrendRange
  /** Custom range only; YYYY-MM-DD. */
  from: string | null
  to: string | null
  table: boolean
}

export interface GeminiKeyStatus {
  hasKey: boolean
  /** Null when there is no key. */
  maskedKey: string | null
  setupComplete: boolean
  preferredLongRideDays: string[]
  geminiModel: string
  geminiModelFallback: boolean
  /** The model that actually answered the last generation (differs from geminiModel after a fallback). */
  geminiLastModel: string | null
  trendCollapsed: boolean
  /** Series and rows switched off on the Trend chart (persisted). */
  trendHidden: TrendHidden
  trendView?: TrendView
  inactivityPauseDays: number
  instantScoreOnNewActivity: boolean
  uiTheme: UiTheme
  mintberryUnlocked: boolean
  freeTrainingMode: boolean
  /** The athlete's goal event; the phase is computed from it (utils/goalEvent.ts). */
  goalEvent?: GoalEvent | null
}

/** A plan or suggestion made without the latest rides (Garmin could not be synced). */
export interface GarminStale { lastSync: string | null }

/** Mirrors RouteIssue in backend/src/services/database.service.ts. */
export type RouteIssue = 'komoot-down' | 'garmin-altitude' | 'no-elevation' | 'no-highlights' | 'type-guessed'

export interface GoalEvent {
  name: string
  /** YYYY-MM-DD, local. */
  date: string
}

// ── Free training mode ────────────────────────────────────────────────────────
// One dateless suggestion instead of a 14-day plan. It only gains a date when the
// athlete syncs it — that press date is what makes it traceable afterwards.

/** `expired`: an automatic regeneration replaced it (`superseded`: the athlete asked for another). */
export type FreeSuggestionStatus =
  | 'open' | 'synced' | 'completed' | 'dismissed' | 'superseded' | 'expired'

export interface FreeSuggestion {
  id: number
  workoutType: WorkoutType
  reason: string
  priority: string
  /** AI guidance on WHEN to ride this — free mode's stand-in for a calendar slot. */
  coachNote: string | null
  structure: WorkoutStructure | null
  loadAssessment: LoadAssessment | null
  status: FreeSuggestionStatus
  generatedAt: string
  syncedAt: string | null
  /** Date the sync button was pressed — also the Garmin calendar date and name prefix. */
  syncedForDate: string | null
  completedDate: string | null
  completedActivityId: string | null
  executionScore: number | null
  executionNote: string | null
  aiFallback?: AiFallback | null
  garminStale?: GarminStale | null
}

export interface FreeTraining {
  suggestion: FreeSuggestion
  history: FreeSuggestion[]
  stale?: boolean
  /** True when this response is the pre-regen suggestion — a fresh AI read is running in
   *  the background and the frontend should poll for it (see pollForUpdate). */
  regenerating?: boolean
}

export type FreeState =
  | 'not-configured' | 'no-suggestion' | 'loading' | 'loaded' | 'error' | 'paused'

export interface DashboardResponse {
  activities: Activity[]
  analysis: Analysis | null
  profile: UserHRProfile | null
}

export interface ActivitiesRefreshResponse {
  activities: Activity[]
  analysis: Analysis | null
  currentProfile: UserHRProfile | null
  newCount: number
  planRegenTriggered?: boolean
  /** The rides could not be fetched from Garmin: what is shown is what was stored. */
  garminFailed?: boolean
}

// ── Route planner ────────────────────────────────────────────────────────────

export type RouteType = 'road' | 'gravel' | 'mtb'

export interface RoutePlace {
  lat: number
  lng: number
  label: string | null
}

export interface RouteHighlight {
  id: number
  name: string
  kind: 'point' | 'segment'
  sport: string
  lat: number
  lng: number
  /** Where along the route it is passed. */
  atKm: number
  lengthKm: number
  imageUrl: string | null
  /** True when the AI built the route around it; false when the route merely passes it. */
  chosen: boolean
  /** Other highlights within 500 m and within 1.5 km of it. Absent on routes made before this was measured. */
  close?: number
  around?: number
}

export interface RouteEffort {
  level: 'easy' | 'moderate' | 'hard' | 'very-hard'
  /** The athlete's median and longest ride lately (minutes). */
  typicalMin: number | null
  longestMin: number | null
  rides: number
}

/** How a route fits the coach's next session (riding time against its length). */
export interface RouteTrainingFit {
  level: 'good' | 'close' | 'poor' | null
  text: string
}

export interface PlannedRoute {
  id: number
  name: string
  description: string | null
  type: RouteType
  status: 'suggested' | 'saved'
  /** 'ai' = built by the AI around highlights it chose, 'garmin' = one of Garmin's own popular loops. */
  source: 'ai' | 'garmin' | 'highlights' | 'import'
  /** Whose routing drew the line; 'mixed' when each stretch came from the one that passed more highlights. */
  router: 'garmin' | 'komoot' | 'mixed'
  /** Share of the line's length (0..1) drawn by Garmin's popularity routing. */
  garminShare: number
  /** Share of the line (0..1) the athlete has not ridden before; null when no ridden tracks are known. */
  newShare: number | null
  targetKm: number | null
  distanceKm: number
  elevationUp: number
  elevationDown: number
  durationMin: number | null
  durationSource: 'athlete' | 'typical' | null
  /** How hard it is for the athlete now, against their own recent rides. */
  effort?: RouteEffort
  /** How it fits the next planned session; absent without a plan or while paused. */
  trainingFit?: RouteTrainingFit
  start: RoutePlace
  /** [lat, lng, altitude] per point. */
  geometry: Array<[number, number, number]>
  highlights: RouteHighlight[]
  /** Shares 0..1 per surface group, or null when the surface is not known. */
  surfaces: { paved: number; cobbles: number; gravel: number; trail: number; unknown: number } | null
  highlightCount: number
  highlightsPer10Km: number
  generatedAt: string | null
  savedAt: string | null
  garminCourseId: string | null
  garminSyncedAt: string | null
  /** The via points the line is routed through, in riding order: the handles when editing. */
  waypoints?: Array<[number, number]>
  /**
   * The surface of the stretch starting at each point of `geometry`, one letter per point
   * (p paved, c cobbles, g gravel, t unpaved, s singletrack, u unknown), or null when not known.
   */
  surfaceLine?: string | null
  /** Whether that surface is Komoot's for the whole line, singletrack included; else it is looked up when opened. */
  surfaceChecked?: boolean
  /** The session it was made for with "Match my training": workout type, and the plan's date (null in free mode). */
  forSession?: string | null
  forDate?: string | null
  /** Set when the highlights (or a rework wish) were not handled by the chosen AI model. */
  aiFallback?: AiFallback | null
  /** What did not go as planned while it was made (texts: ROUTE_ISSUE_TEXT in utils/routes.ts). */
  issues?: RouteIssue[]
  /** Rides that followed it, recognised by their GPS track, newest first. */
  rides?: RouteRide[]
}

/** A ride that followed a saved route. */
export interface RouteRide {
  activityId: string
  date: string
  minutes: number
  distanceKm: number
  rpe: number | null
  feeling: number | null
  /** The coach's execution score for that day's session, when there is one. */
  score: number | null
  note: string | null
  /** The session it was ridden as, when the route was made for one and ridden that day. */
  asSession: string | null
}

/** One course in the athlete's Garmin account, as listed for importing. */
export interface GarminCourseSummary {
  courseId: string
  name: string
  distanceKm: number
  elevationUp: number
  typeKey: string | null
  createdAt: string | null
}

/**
 * When a Komoot highlight was created and last had a tip or photo added (ISO dates), and the
 * athlete's latest ride past it (YYYY-MM-DD, from their Garmin tracks), or null.
 */
export interface HighlightDates {
  createdAt: string | null
  lastActivityAt: string | null
  riddenAt?: string | null
}

/**
 * Which router draws the line where Garmin's and Komoot's differ: one is kept unless the other
 * passes clearly more highlights (or unpaved), or `both`: the better line wins, Garmin breaks a tie.
 */
export type RoutingPreference = 'garmin' | 'both' | 'komoot'

/** `effort`: the level asked for, or null (Any) when the distance alone decides. */
export interface RouteForm { type: RouteType; distanceKm: number; count: number; adventure: boolean; effort?: RouteEffort['level'] | null; staleMonths?: number; hideStale?: boolean; matchTraining?: boolean; spread?: boolean; routing?: RoutingPreference; folded?: boolean }

export interface RoutePrefs {
  home: RoutePlace | null
  last: { start: RoutePlace; distanceKm: number; type: RouteType; count: number; adventure?: boolean } | null
  /** The form as it was last left, generated or not. */
  form?: RouteForm | null
  /** The map's layer choices as they were last left. */
  map?: RouteMapLayers
}

export interface RouteMapLayers { base: 'standard' | 'cycling'; heatmap: boolean; kmMarks: boolean; highlights: boolean }

export interface RouteProgress {
  step: 'highlights' | 'history' | 'age' | 'ai' | 'routing' | 'naming'
  done?: number
  total?: number
}

export interface RouteLimits {
  minKm: number
  maxKm: number
  maxCount: number
  maxWishes: number
}

/** Effort as a choice in the planner's form: the distance per level, per bike type, at the athlete's pace. */
export interface EffortChoice {
  level: RouteEffort['level']
  targetKm: number
  /** Up to this distance a route counts as this level; null for the last one. */
  maxKm: number | null
}
export type EffortScale = Record<RouteType, { minPerKm: number; levels: EffortChoice[] }>

export interface RoutesResponse {
  suggestions: PlannedRoute[]
  saved: PlannedRoute[]
  prefs: RoutePrefs
  progress: RouteProgress | null
  limits: RouteLimits
  effortScale?: EffortScale
  /** Per saved route: whether a hand edit can be undone / redone (this backend session). */
  editHistory?: Record<number, { canUndo: boolean; canRedo: boolean }>
  /** Saved routes left mid-edit (neither Done nor Cancel): opened in edit mode again. */
  editing?: number[]
  /** "Match my training": the coach's next session and its distance per bike type, or null. */
  training?: RouteTraining | null
}

/** The coach's next session as the planner sees it: "tomorrow's Threshold", 65 min, 27 km on gravel. */
export interface RouteTraining {
  label: string
  type: string
  minutes: number
  restToday: boolean
  /** Free training mode: the session is the open suggestion, not a day in a plan. */
  free: boolean
  /** The plan's date of the session (null in free mode). */
  date: string | null
  kmByType: Record<RouteType, number>
}

/** What the athlete can ask of one finished route. */
export type RouteAdjustment = 'unpaved' | 'paved' | 'highlights' | 'shorter' | 'longer' | 'custom'

export interface RouteRequest {
  start: RoutePlace
  distanceKm: number
  type: RouteType
  count: number
  wishes: string
  /** Variety before the wishes: one route follows them, the others spread over directions. */
  spread?: boolean
  /** Which router's line is preferred where Garmin's and Komoot's differ. */
  routing?: RoutingPreference
  /** Outdated highlights: after how many quiet months, and whether to leave them out. */
  staleMonths?: number
  hideStale?: boolean
  /** Adventure mode: steer away from roads already ridden and from the saved routes. */
  adventure: boolean
  /** Build for the coach's next session: the backend sets the distance from it. */
  matchTraining?: boolean
  /** A specific day's session (the plan card's "Find a route") instead of the next one. */
  sessionDate?: string | null
}

// ── Coach's view (Trend card) ────────────────────────────────────────────────

/** One figure, computed by the backend: now (or the last six weeks) against before. */
export interface ReviewFigure { label: string; recent: string; baseline: string; group?: 'trend' | 'rides' }

export interface ReviewPeriod { from: string; to: string; days: number; rides: number }

/** A headline and three short paragraphs; the figures behind them are shown on request. */
export interface RideReview {
  generatedAt: string
  model: string | null
  newestRideStart: string
  recent: ReviewPeriod
  baseline: ReviewPeriod | null
  headline: string
  /** How you are developing: fitter, stronger, against your own past. */
  progress: string
  goingWell: string
  ahead: string
  figures: ReviewFigure[]
}

export interface RideReviewState {
  review: RideReview | null
}
