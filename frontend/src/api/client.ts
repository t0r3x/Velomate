/**
 * API client — thin fetch() wrappers for every backend endpoint.
 * All calls use relative URLs so the app works on any hostname/port.
 */
import type {
  Activity,
  DailyCheckin,
  UiTheme,
  ReplacedSyncedWorkout,
  UserHRProfile,
  FreeTraining,
  Recommendation,
  GeminiKeyStatus,
  TrendHidden,
  TrendView,
  DashboardResponse,
  ActivitiesRefreshResponse,
  SyncResult,
  PausedResponse,
  PlannedRoute,
  HighlightDates,
  GarminCourseSummary,
  RouteTraining,
  RoutePlace,
  RoutePrefs,
  RouteProgress,
  RouteRequest,
  RoutesResponse, RouteAdjustment, RouteForm, RouteHighlight, RouteMapLayers, RouteType,
  RideReviewState, GoalEvent } from '@/types'

class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: string
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

async function request<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...options.headers },
    ...options
  })
  if (!res.ok) {
    let details: string | undefined
    try {
      const body = await res.json()
      details = body.details || body.error || JSON.stringify(body)
    } catch { /* ignore */ }
    console.error('[API]', options.method ?? 'GET', path, res.status, details)
    throw new ApiError(res.status, `HTTP ${res.status}`, details)
  }
  return res.json() as Promise<T>
}

// ── Auth ──────────────────────────────────────────────────────────────────────

export const getStatus = () =>
  request<{ loggedIn: boolean }>('/api/status')

export const postLogin = (username: string, password: string) =>
  request<{ success?: boolean; mfaRequired?: boolean }>('/api/login', {
    method: 'POST',
    body: JSON.stringify({ username, password })
  })

export const postMfa = (code: string) =>
  request<{ success: boolean }>('/api/mfa', {
    method: 'POST',
    body: JSON.stringify({ code })
  })

export const postLogout = () =>
  request<void>('/api/logout', { method: 'POST' })

// ── Dashboard ─────────────────────────────────────────────────────────────────

export const getDashboard = () =>
  request<DashboardResponse>('/api/dashboard')

// ── Activities ────────────────────────────────────────────────────────────────

export const postActivitiesRefresh = () =>
  request<ActivitiesRefreshResponse>('/api/activities/refresh', { method: 'POST' })

/** Rate a ride. Written to Garmin first; a rejection there means nothing was saved. */
export const postActivityFeedback = (
  activityId: string,
  feedback: { rpe?: number | null; feeling?: number | null }
) =>
  request<{ success: boolean; activities: Activity[]; regenerating: boolean; replacedSyncedWorkout: ReplacedSyncedWorkout | null }>(
    `/api/activities/${activityId}/feedback`,
    { method: 'POST', body: JSON.stringify(feedback) }
  )

// ── Coach's view (Trend card) ─────────────────────────────────────────────────

/** The view the coach wrote with the last plan update. */
export const getRideReview = () =>
  request<RideReviewState>('/api/review')

// ── Daily check-in ────────────────────────────────────────────────────────────

export const getCheckinsSince = (from: string) =>
  request<{ checkins: DailyCheckin[] }>(`/api/checkins?from=${encodeURIComponent(from)}`)

export const getCheckin = () =>
  request<{ today: DailyCheckin | null; history: DailyCheckin[] }>('/api/checkin')

/** Record (or correct) today's answer. `regenerating` says whether the plan is adapting to it. */
export const postCheckin = (feeling: number, note?: string) =>
  request<{ saved: boolean; today: DailyCheckin; history: DailyCheckin[]; regenerating: boolean; replacedSyncedWorkout: ReplacedSyncedWorkout | null }>(
    '/api/checkin',
    { method: 'POST', body: JSON.stringify({ feeling, note }) }
  )

/** Clear today's rating so the next generation runs as if it was never entered. */
export const deleteCheckin = () =>
  request<{ cleared: boolean; today: null; history: DailyCheckin[]; regenerating: boolean; replacedSyncedWorkout: ReplacedSyncedWorkout | null }>(
    '/api/checkin',
    { method: 'DELETE' }
  )

export const postTheme = (theme: UiTheme) =>
  request<{ saved: boolean; theme: UiTheme }>('/api/settings/theme', {
    method: 'POST',
    body: JSON.stringify({ theme })
  })

// ── Profile ───────────────────────────────────────────────────────────────────

export const getProfile = () =>
  request<UserHRProfile>('/api/profile')

export const postProfile = (profile: Partial<UserHRProfile>) =>
  request<{ success: boolean; profile?: UserHRProfile }>('/api/profile', {
    method: 'POST',
    body: JSON.stringify(profile)
  })

// ── Settings ──────────────────────────────────────────────────────────────────

export const getGeminiKeyStatus = () =>
  request<GeminiKeyStatus>('/api/settings/gemini-key')

export const postGeminiKey = (apiKey: string) =>
  request<void>('/api/settings/gemini-key', {
    method: 'POST',
    body: JSON.stringify({ apiKey })
  })

export const deleteGeminiKey = () =>
  request<{ removed: boolean }>('/api/settings/gemini-key', { method: 'DELETE' })

export const postGeminiModel = (model: string) =>
  request<void>('/api/settings/gemini-model', {
    method: 'POST',
    body: JSON.stringify({ model })
  })

export const postGeminiModelFallback = (enabled: boolean) =>
  request<void>('/api/settings/gemini-model-fallback', {
    method: 'POST',
    body: JSON.stringify({ enabled })
  })

export const postTrendHidden = (hidden: TrendHidden) =>
  request<void>('/api/settings/trend-hidden', {
    method: 'POST',
    body: JSON.stringify(hidden)
  })

export const postTrendView = (view: TrendView) =>
  request<void>('/api/settings/trend-view', {
    method: 'POST',
    body: JSON.stringify(view)
  })

export const postTrendCollapsed = (collapsed: boolean) =>
  request<void>('/api/settings/trend-collapsed', {
    method: 'POST',
    body: JSON.stringify({ collapsed })
  })

export const postPreferredDays = (days: string[]) =>
  request<void>('/api/settings/preferred-long-ride-days', {
    method: 'POST',
    body: JSON.stringify({ days })
  })

export const postInactivityPauseDays = (days: number) =>
  request<void>('/api/settings/inactivity-pause-days', {
    method: 'POST',
    body: JSON.stringify({ days })
  })

export const postSetupComplete = () =>
  request<void>('/api/settings/setup-complete', { method: 'POST' })

export const postInstantScoreOnNewActivity = (enabled: boolean) =>
  request<void>('/api/settings/instant-score-on-new-activity', {
    method: 'POST',
    body: JSON.stringify({ enabled })
  })

export const postFreeTrainingMode = (enabled: boolean) =>
  request<void>('/api/settings/free-training-mode', {
    method: 'POST',
    body: JSON.stringify({ enabled })
  })

export const getTrainingGoals = () =>
  request<{ goals: string }>('/api/settings/training-goals')

export const postTrainingGoals = (goals: string) =>
  request<{ saved: boolean }>('/api/settings/training-goals', {
    method: 'POST',
    body: JSON.stringify({ goals })
  })

export const postGoalEvent = (goalEvent: GoalEvent | null) =>
  request<{ goalEvent: GoalEvent | null; regenerating: boolean; replacedSyncedWorkout: ReplacedSyncedWorkout | null }>(
    '/api/settings/goal-event', { method: 'POST', body: JSON.stringify({ goalEvent }) })

// ── Recommendation ────────────────────────────────────────────────────────────

export const getRecommendation = () =>
  request<Recommendation | { notConfigured: true } | { noData: true } | PausedResponse>('/api/recommendation')

export const postRefreshRecommendation = () =>
  request<Recommendation>('/api/recommendation/refresh', { method: 'POST' })

export const postCancelRecommendation = () =>
  request<{ cancelled: boolean }>('/api/recommendation/cancel', { method: 'POST' })

export const postSkipToday = (date?: string) =>
  request<Recommendation>('/api/recommendation/skip-today', {
    method: 'POST',
    body: date ? JSON.stringify({ date }) : undefined
  })

export const postReschedule = (fromDate: string, toDate: string) =>
  request<Recommendation>('/api/recommendation/reschedule', {
    method: 'POST',
    body: JSON.stringify({ fromDate, toDate })
  })

// ── Training pause ────────────────────────────────────────────────────────────

export const postPauseTraining = (reason?: string) =>
  request<PausedResponse>('/api/training/pause', {
    method: 'POST',
    body: JSON.stringify({ reason: reason || '' })
  })

export const postResumeTraining = () =>
  request<{ resumed: true; regenerating?: boolean }>('/api/training/resume', { method: 'POST' })

// ── Free training ─────────────────────────────────────────────────────────────

export const getFreeTraining = () =>
  request<FreeTraining | { notConfigured: true } | { noSuggestion: true; regenerating?: boolean } | PausedResponse>('/api/free-training')

export const postFreeTrainingRefresh = () =>
  request<FreeTraining>('/api/free-training/refresh', { method: 'POST' })

export const postFreeTrainingCancel = () =>
  request<{ cancelled: boolean }>('/api/free-training/cancel', { method: 'POST' })

export const postFreeTrainingDismiss = () =>
  request<FreeTraining>('/api/free-training/dismiss', { method: 'POST' })

export const postFreeTrainingSync = () =>
  request<SyncResult & FreeTraining>('/api/free-training/sync', { method: 'POST' })

// ── Sync ──────────────────────────────────────────────────────────────────────

/** This week's workouts, each on its own plan day (the backend reads the dates from the stored plan). */
export const postSyncWorkouts = () =>
  request<SyncResult>('/api/sync-workouts', {
    method: 'POST',
    body: JSON.stringify({})
  })

// ── Route planner ─────────────────────────────────────────────────────────────

export const getRoutes = () => request<RoutesResponse>('/api/routes')

export const getRouteProgress = () => request<{ progress: RouteProgress | null; partial?: PlannedRoute[]; notice?: string | null }>('/api/routes/progress')

export const postGenerateRoutes = (body: RouteRequest) =>
  request<{ suggestions: PlannedRoute[]; prefs: RoutePrefs; notice?: string | null }>('/api/routes/generate', {
    method: 'POST',
    body: JSON.stringify(body)
  })

/** Stop the running route generation; the suggestions stay as they were. */
export const postCancelRoutes = () =>
  request<{ cancelled: boolean }>('/api/routes/cancel', { method: 'POST' })

export const postRouteForm = (form: RouteForm) =>
  request<{ prefs: RoutePrefs }>('/api/routes/form', { method: 'POST', body: JSON.stringify(form) })

export const postRouteMap = (layers: RouteMapLayers) =>
  request<{ prefs: RoutePrefs }>('/api/routes/map', { method: 'POST', body: JSON.stringify(layers) })

export const postRouteHome = (home: RoutePlace | null) =>
  request<{ prefs: RoutePrefs }>('/api/routes/home', { method: 'POST', body: JSON.stringify({ home }) })

export const getRoutePlaces = (q: string, near?: { lat: number; lng: number }) => {
  const params = new URLSearchParams({ q })
  if (near) { params.set('lat', String(near.lat)); params.set('lng', String(near.lng)) }
  return request<{ places: Array<{ lat: number; lng: number; label: string }> }>(`/api/routes/places?${params}`)
}

export const getRoutePlaceName = (lat: number, lng: number) =>
  request<{ label: string | null }>(`/api/routes/place-name?lat=${lat}&lng=${lng}`)

export const postSaveRoute = (id: number) =>
  request<{ route: PlannedRoute }>(`/api/routes/${id}/save`, { method: 'POST' })

export const postReworkRoute = (id: number, adjust: RouteAdjustment, adventure: boolean, wish?: string) =>
  request<{ route: PlannedRoute; summary: string | null; unchanged?: boolean; notice?: string | null }>(`/api/routes/${id}/rework`, {
    method: 'POST',
    body: JSON.stringify({ adjust, adventure, wish })
  })

/**
 * A hand edit: the line grabbed at `from`, or via point `moveIndex` moved; both dropped at `to`.
 * Or via point `removeIndex` taken out: the line then goes straight on to the next point.
 */
export interface RouteEditChange {
  from?: { lat: number; lng: number }
  moveIndex?: number
  removeIndex?: number
  /** A point added on the line here; the line itself stays. */
  insertAt?: { lat: number; lng: number }
  to?: { lat: number; lng: number }
}

export const postReshapeRoute = (id: number, change: RouteEditChange) =>
  request<{ route: PlannedRoute; canUndo: boolean; canRedo: boolean; wasInGarmin: boolean }>(`/api/routes/${id}/reshape`, {
    method: 'POST',
    body: JSON.stringify(change)
  })

/** A saved route the other way round (routed again, so one-way streets are kept); undo puts it back. */
export const postReverseRoute = (id: number) =>
  request<{ route: PlannedRoute; changedKm: number; canUndo: boolean; canRedo: boolean; wasInGarmin: boolean }>(
    `/api/routes/${id}/reverse`, { method: 'POST' }
  )

/** Done: the hand edit is the route now. */
export const postRouteEditDone = (id: number) =>
  request<{ route: PlannedRoute; canUndo: boolean; canRedo: boolean }>(`/api/routes/${id}/edit-done`, { method: 'POST' })

/** Cancel: the route as it was before the edit began. */
export const postRouteEditCancel = (id: number) =>
  request<{ route: PlannedRoute; putBack: boolean; canUndo: boolean; canRedo: boolean }>(`/api/routes/${id}/edit-cancel`, { method: 'POST' })

/** Undo or redo a hand edit. */
export const postStepRouteEdit = (id: number, direction: 'undo' | 'redo') =>
  request<{ route: PlannedRoute; canUndo: boolean; canRedo: boolean }>(`/api/routes/${id}/${direction}-edit`, { method: 'POST' })

/** Highlights a route does not pass: along it, or in a view (centre and radius) while editing. */
export const getNearbyHighlights = (id: number, view?: { lat: number; lng: number; radiusKm: number }) =>
  request<{ highlights: RouteHighlight[] }>(
    view
      ? `/api/routes/${id}/nearby?lat=${view.lat.toFixed(5)}&lng=${view.lng.toFixed(5)}&radiusKm=${view.radiusKm.toFixed(2)}`
      : `/api/routes/${id}/nearby`
  )

/** The surface per point filled in for a route stored without one. */
export const postFillRouteSurface = (id: number) =>
  request<{ route: PlannedRoute }>(`/api/routes/${id}/surface-line`, { method: 'POST' })

/** When each highlight of a route was created and last had a tip or photo. */
export const getRouteHighlightDates = (id: number) =>
  request<{ dates: Record<number, HighlightDates> }>(`/api/routes/${id}/highlight-dates`)

/** "Match my training" as it stands now (the coach's next session and its km per bike type). */
export const getRouteTraining = (date?: string | null) =>
  request<{ training: RouteTraining | null }>(`/api/routes/training${date ? `?date=${encodeURIComponent(date)}` : ''}`)

/** A route made for a session, sent to Garmin with that session's workout. */
export const postSendRouteWithWorkout = (id: number) =>
  request<{ route: PlannedRoute; day: string; workoutError: string | null; workoutWarnings?: string[] }>(`/api/routes/${id}/send-with-workout`, { method: 'POST' })

/** The athlete's Garmin courses, each marked when already saved here. */
export const getGarminCoursesForImport = () =>
  request<{ courses: Array<GarminCourseSummary & { imported: boolean }> }>('/api/routes/import/garmin-courses')

/** A Garmin course imported as a saved route. */
export const postImportGarminCourse = (courseId: string, type?: RouteType) =>
  request<{ route: PlannedRoute }>('/api/routes/import/garmin', { method: 'POST', body: JSON.stringify({ courseId, type }) })

/** A GPX file imported as a saved route (sent as the raw body: it can be megabytes). */
export const postImportGpx = (gpx: string, type: RouteType, fileName: string) =>
  request<{ route: PlannedRoute }>(
    `/api/routes/import/gpx?type=${encodeURIComponent(type)}&name=${encodeURIComponent(fileName)}`,
    { method: 'POST', headers: { 'Content-Type': 'application/gpx+xml' }, body: gpx }
  )

/** A saved route renamed. */
export const postRenameRoute = (id: number, name: string) =>
  request<{ route: PlannedRoute; wasInGarmin: boolean }>(`/api/routes/${id}/rename`, {
    method: 'POST', body: JSON.stringify({ name })
  })

export const deleteRoute = (id: number) =>
  request<{ success: true }>(`/api/routes/${id}`, { method: 'DELETE' })

export const postSendRouteToGarmin = (id: number) =>
  request<{ route: PlannedRoute; alreadySent: boolean }>(`/api/routes/${id}/send-to-garmin`, { method: 'POST' })

export const routeGpxUrl = (id: number) => `/api/routes/${id}/gpx`

/** The HTTP status of a failed call, or null when it never got an answer. */
export const apiErrorStatus = (err: unknown): number | null =>
  err instanceof ApiError ? err.status : null

/** The backend's own words for a failed call ({ error }), when it sent any. */
export const apiErrorText = (err: unknown): string | null =>
  err instanceof ApiError && err.details ? err.details : null
