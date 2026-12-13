import express, { Request, Response } from 'express';
import { linkRiddenRoutes, backfillSurfaces } from './services/route.service';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import axios from 'axios';
import { getGarminClient, trySessionAuth, invalidateAuthCache } from './services/garmin.service';
import { GarminSSOClient } from './services/sso.service';
import { finalizeLogin } from './services/garmin.service';
import { loadProfile, saveProfile, calculateDefaultZones } from './services/profile.service';
import { fetchCyclingActivities, assessProgression, fetchAndStoreRecentFeedback, pushActivityFeedback, findDeletedActivities } from './services/activity.service';
import { syncAndScheduleWorkouts, syncFreeWorkout, NothingToSyncError } from './services/workout.service';
import {
  upsertActivities, deleteActivities,
  getStoredActivities,
  updateActivityFeedback,
  upsertCheckin,
  getCheckin,
  deleteCheckin,
  getRecentCheckins,
  getCheckinsSince,
  upsertAnalysis,
  getStoredAnalysis,
  upsertProfileDB,
  getStoredProfile,
  getSetting,
  setSetting,
  deleteSetting,
  getStoredRecommendation,
  updatePlanEntryStatus,
  swapPlanEntryDates,
  getCurrentFreeSuggestion,
  getFreeSuggestionById,
  getFreeSuggestionHistory,
  markFreeSuggestionSynced,
  markFreeSuggestionCompleted,
  markFreeSuggestionDismissed,
  restoreDismissedFreeSuggestion
} from './services/database.service';
import {
  generateRecommendation,
  getGeminiKey,
  maskKey,
  classifyCompletedEntries,
  detectAutoSkippedEntries,
  getGeminiModel,
  isModelFallbackEnabled,
  normalizeModelId,
  isValidModelId,
  generateFreeSuggestion,
  isFreeTrainingMode,
  findRideForFreeSuggestion,
  isGenerationInFlight,
  cancelGeneration,
  isGenerationCancelled
} from './services/gemini.service';
import {
  getPowerProfile, getFtp, setFtpFromAthlete, applyGarminFtp, findFtpInPayload,
  isSaneFtp, FTP_MIN, FTP_MAX,
} from './services/power.service';
import { getAgeProfile, getAge, setAgeFromAthlete, applyGarminBirthDate, isSaneAge, AGE_MIN, AGE_MAX } from './services/age.service';
import { getStoredReview } from './services/review.service';
import { GARMIN_SYNC_FAILED_KEY } from './services/gemini.service';
import { parseGoalEvent, sanitizeGoalEvent, goalStatus, daysBetween, GOAL_MAX_DAYS_AHEAD } from './services/goal-event';
import { UserHRProfile } from './types';
import { localDate, localDateTime, normalizeStartTime, APP_NAME, fromRpe, fromFeeling } from './utils';
import logger from './logger';
import { routePlannerRouter } from './route-planner.router';

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 2012;

/**
 * Network interface to listen on.
 *
 * Loopback by default: no API route is authenticated, and Electron only ever talks to
 * 127.0.0.1 (see electron-main.js), so a 0.0.0.0 bind buys nothing and lets anyone on the
 * same network read the athlete's ride history, dump the debug endpoints, overwrite the AI
 * key or push workouts to their Garmin account. Deployments that genuinely need remote
 * access — Docker port mapping, a Pi on the LAN — opt in with BIND_HOST=0.0.0.0.
 */
const BIND_HOST = process.env.BIND_HOST || '127.0.0.1';

app.use(cors());
app.use(express.json());

// Serve static files from the Vue build output
const frontendPath = path.join(__dirname, '../../frontend/dist');
app.use(express.static(frontendPath));

// ── Helpers ───────────────────────────────────────────────────────────────────

const getBearerToken = (): string | null => {
  const client = getGarminClient();
  return (client.client as any).oauth2Token?.access_token ?? null;
};

const garminApi = async (apiPath: string) => {
  const token = getBearerToken();
  if (!token) throw new Error('No active Garmin session.');
  const response = await axios.get(`https://connectapi.garmin.com${apiPath}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  return response.data;
};

// Garmin's own detected LTHR (userprofile-service) — real per-account data, when available,
// instead of Velomate's ×0.88-of-maxHR guess. Confirmed via /api/debug/garmin-hr-data that
// Garmin does populate this (thresholdHeartRateAutoDetected: true) for at least some accounts.
// Also returns Garmin's FTP, read from the same payload when it is there. Accounts that keep it
// elsewhere get it from the biometric service. Neither location is confirmed against a real
// power-meter account yet, so both are searched by field name (findFtpInPayload).
// The same payload carries the athlete's birth date (userData.birthDate), for their age.
const fetchGarminThresholds = async (): Promise<{ lthr: number | null; ftp: number | null; birthDate: unknown }> => {
  if (!getBearerToken()) return { lthr: null, ftp: null, birthDate: null };
  let lthr: number | null = null;
  let ftp: number | null = null;
  let birthDate: unknown = null;
  try {
    const settings = await garminApi('/userprofile-service/userprofile/user-settings/');
    const raw = settings?.userData?.lactateThresholdHeartRate;
    lthr = typeof raw === 'number' && raw > 100 && raw < 250 ? raw : null;
    ftp  = findFtpInPayload(settings?.userData);
    birthDate = settings?.userData?.birthDate ?? null;
  } catch { /* non-fatal — caller falls back to the estimate */ }
  if (ftp == null) {
    try {
      ftp = findFtpInPayload(await garminApi('/biometric-service/biometric/latestFunctionalThresholdPower/CYCLING'));
    } catch { /* no FTP on this account — power keeps working without it */ }
  }
  return { lthr, ftp, birthDate };
};

// Returns the active HR profile: DB → config.json fallback → defaults, with the power
// fields (FTP etc., see power.service.ts) attached. Those are stored separately and are
// ignored by upsertProfileDB(), so passing the result back into it is safe.
const getActiveProfile = async (): Promise<UserHRProfile & ReturnType<typeof getPowerProfile> & ReturnType<typeof getAgeProfile>> => {
  const dbProfile = getStoredProfile();
  if (dbProfile) return { ...dbProfile, ...getPowerProfile(), ...getAgeProfile() };

  // Fallback: load from config.json and migrate to DB
  const fileProfile = loadProfile();
  upsertProfileDB(fileProfile);
  return { ...fileProfile, ...getPowerProfile(), ...getAgeProfile() };
};

// ── On-startup migration: move config.json profile to DB if DB is empty ───────
(async () => {
  try {
    if (!getStoredProfile()) {
      const fileProfile = loadProfile();
      if (fileProfile) {
        upsertProfileDB(fileProfile);
        logger.info('[DB] Migrated profile from config.json to database.');
      }
    }
  } catch (e) {
    logger.warn('[DB] Profile migration skipped: ' + JSON.stringify(e));
  }
})();

// ── Auth ──────────────────────────────────────────────────────────────────────

const ssoClients = new Map<string, GarminSSOClient>();

app.get('/api/status', async (req: Request, res: Response) => {
  // Dev-only: lets scripts/dev-with-athlete.js open the dashboard straight into a
  // synthetic test athlete's plan, which has no real Garmin session to check against.
  // Only ever set by that script — never touched by electron:build/electron:publish.
  if (process.env.VELOMATE_SKIP_AUTH === '1') {
    res.json({ loggedIn: true });
    return;
  }
  try {
    const sessionValid = await trySessionAuth();
    res.json({ loggedIn: sessionValid });
  } catch {
    res.json({ loggedIn: false });
  }
});

app.post('/api/logout', (_req: Request, res: Response) => {
  invalidateAuthCache();
  logger.info('[Auth] User logged out — session invalidated');
  res.json({ loggedOut: true });
});

app.post('/api/login', async (req: Request, res: Response) => {
  const { username, password } = req.body;
  const maskedUser = username ? username.replace(/(?<=.).(?=.*@)/g, '*') : '(unknown)';
  logger.info(`[Auth] Login attempt: ${maskedUser}`);
  try {
    const ssoClient = new GarminSSOClient();
    const result = await ssoClient.initiate(username, password);

    if ('mfaRequired' in result) {
      ssoClients.set('last', ssoClient);
      logger.info(`[Auth] MFA required for ${maskedUser}`);
      return res.json({ mfaRequired: true });
    }
    if ('success' in result && result.ticket) {
      await finalizeLogin(result.ticket, ssoClient);
      logger.info(`[Auth] Login successful: ${maskedUser}`);
      return res.json({ success: true });
    }
    logger.warn(`[Auth] Login failed: ${maskedUser}`);
    res.status(401).json({ error: 'Login failed.' });
  } catch (error: any) {
    logger.error(`[Auth] Login error for ${maskedUser}: ${error.message}`);
    res.status(401).json({ error: 'Authentication failed.', details: error.message });
  }
});

app.post('/api/mfa', async (req: Request, res: Response) => {
  const { code } = req.body;
  const ssoClient = ssoClients.get('last');
  if (!ssoClient) return res.status(400).json({ error: 'No active MFA session.' });

  logger.info('[Auth] MFA code submitted');
  try {
    const result = await ssoClient.verify(code);
    if (result.success && result.ticket) {
      await finalizeLogin(result.ticket, ssoClient);
      ssoClients.delete('last');
      logger.info('[Auth] MFA verification successful — session established');
      return res.json({ success: true });
    }
    logger.warn('[Auth] MFA verification failed — wrong code?');
    res.status(401).json({ error: 'MFA verification failed.' });
  } catch (error: any) {
    logger.error(`[Auth] MFA error: ${error.message}`);
    res.status(401).json({ error: 'MFA failed.', details: error.message });
  }
});

// ── Dashboard — single endpoint for initial page load ─────────────────────────
// Returns all persisted data (no Garmin call). Fast, always works offline.
app.get('/api/dashboard', async (req: Request, res: Response) => {
  try {
    const activities = getStoredActivities();
    const analysis   = getStoredAnalysis();
    const profile    = await getActiveProfile();
    res.json({ activities, analysis, profile });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to load dashboard data.', details: error.message });
  }
});

// ── Profile ───────────────────────────────────────────────────────────────────

app.get('/api/profile', async (req: Request, res: Response) => {
  try {
    const profile = await getActiveProfile();

    // If not customised yet, try to enrich from Garmin user settings
    if (!profile.hasCustomOverrides && getBearerToken()) {
      try {
        const settings    = await garminApi('/userprofile-service/userprofile/user-settings/');
        const garminMaxHr = settings?.userData?.maxHrBpm;
        const garminLthr  = settings?.userData?.lactateThresholdHeartRate;

        let changed = false;
        if (garminMaxHr && garminMaxHr > 100) {
          profile.maxHr = garminMaxHr;
          changed = true;
        }
        // Prefer Garmin's own detected LTHR over the ×0.87 estimate — independent of
        // whether maxHr itself changed (some accounts expose one field but not the other).
        if (typeof garminLthr === 'number' && garminLthr > 100 && garminLthr < profile.maxHr) {
          profile.lthr = garminLthr;
          changed = true;
        } else if (garminMaxHr && garminMaxHr > 100) {
          profile.lthr = Math.round(garminMaxHr * 0.87);
        }

        if (changed) {
          profile.zones = calculateDefaultZones(profile.lthr, profile.maxHr);
          upsertProfileDB(profile);
          logger.info(`[Profile] Synced from Garmin — maxHR=${profile.maxHr}, LTHR=${profile.lthr}${typeof garminLthr === 'number' ? ' (real)' : ' (estimated)'}`);
        }
      } catch { /* non-fatal */ }
    }

    res.json(profile);
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to load profile.', details: error.message });
  }
});

app.post('/api/profile', async (req: Request, res: Response) => {
  const { maxHr, lthr, zones, ftp, age } = req.body;
  if (!maxHr || !lthr || !zones) {
    return res.status(400).json({ error: 'maxHr, lthr, and zones are required.' });
  }
  // FTP is optional and only touched when the field is sent: null clears it, a number sets it.
  if (ftp !== undefined && ftp !== null && !isSaneFtp(ftp)) {
    return res.status(400).json({ error: `FTP must be between ${FTP_MIN} and ${FTP_MAX} W.` });
  }
  // Age follows the same rule: absent leaves it alone, null clears it.
  if (age !== undefined && age !== null && !isSaneAge(age)) {
    return res.status(400).json({ error: `Age must be a whole number between ${AGE_MIN} and ${AGE_MAX}.` });
  }
  if (ftp !== undefined) setFtpFromAthlete(ftp);
  if (age !== undefined) setAgeFromAthlete(age);

  const profile: UserHRProfile = {
    maxHr, lthr, zones,
    hasCustomOverrides: true,
    lastUpdated: new Date().toISOString()
  };

  upsertProfileDB(profile);
  saveProfile(profile); // keep config.json in sync for backward compat
  logger.info(`[Profile] Saved — maxHR: ${maxHr} bpm, LTHR: ${lthr} bpm, zones: Z1≤${zones.z1?.max} Z2≤${zones.z2?.max} Z3≤${zones.z3?.max} Z4≤${zones.z4?.max} Z5≤${maxHr}${ftp !== undefined ? `, FTP: ${getFtp().ftp ?? 'not set'} (${getFtp().source ?? '-'})` : ''}${age !== undefined ? `, age: ${getAge().age ?? 'not set'} (${getAge().source ?? '-'})` : ''}`);
  res.json({ success: true, profile: { ...profile, ...getPowerProfile(), ...getAgeProfile() } });
});

// ── Activities ────────────────────────────────────────────────────────────────

// Return stored activities + analysis (no Garmin call)
app.get('/api/activities', async (req: Request, res: Response) => {
  try {
    const activities = getStoredActivities();
    const analysis   = getStoredAnalysis();
    const profile    = await getActiveProfile();
    res.json({ activities, analysis, currentProfile: profile });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to load activities.', details: error.message });
  }
});

// ── Free training helpers ─────────────────────────────────────────────────────

/**
 * Free-mode equivalent of classifyCompletedEntries(): matches a synced suggestion to the
 * ride that followed it and marks it completed, so the next AI call can score it.
 * Returns the id of the suggestion that just completed, or null when nothing changed.
 */
const settleFreeSuggestion = (): number | null => {
  const current = getCurrentFreeSuggestion();
  if (!current || current.status !== 'synced' || !current.syncedForDate) return null;

  const ride = findRideForFreeSuggestion(current.syncedForDate, current.syncedAt);
  if (!ride) return null;

  const rideDate = ride.startTime.slice(0, 10);
  markFreeSuggestionCompleted(current.id, rideDate, String(ride.activityId));
  logger.info(`[Free] Suggestion #${current.id} (${current.workoutType}, synced for ${current.syncedForDate}) matched to ride on ${rideDate} — marked completed`);
  return current.id;
};

/** 409 when a request targets the mode the athlete is not currently in. */
const requireMode = (res: Response, wantFree: boolean): boolean => {
  if (isFreeTrainingMode() === wantFree) return true;
  res.status(409).json({
    error: wantFree
      ? 'Free training mode is not enabled.'
      : 'Free training mode is enabled — the weekly plan is inactive.'
  });
  return false;
};

// ── Shared activity sync helper ───────────────────────────────────────────────
//
// Pulls fresh cycling activities from Garmin, updates DB + analysis, and
// classifies any newly-completed plan entries.  Must be called before every
// generateRecommendation() so the AI always works with up-to-date ride data.
//
// Returns true on success, false when not authenticated or Garmin API fails.
// Never throws — callers may proceed with existing DB data on failure.

const syncActivitiesFromGarmin = async (): Promise<boolean> => {
  try {
    const isAuthenticated = await trySessionAuth();
    if (!isAuthenticated) {
      logger.info('[Sync] Not authenticated with Garmin — skipping activity sync');
      setSetting(GARMIN_SYNC_FAILED_KEY, new Date().toISOString());
      return false;
    }

    const prevCount = getStoredActivities().length;
    logger.info(`[Sync] Fetching cycling activities from Garmin (currently ${prevCount} stored)…`);
    const { rides: freshActivities, coveredFrom } = await fetchCyclingActivities(365);
    upsertActivities(freshActivities);
    const newCount = getStoredActivities().length - prevCount;
    logger.info(`[Sync] Fetched ${freshActivities.length} from Garmin → ${newCount > 0 ? `+${newCount} new` : 'no new'} (${getStoredActivities().length} total stored)`);
    // Rides deleted in Garmin (a duplicate, usually) go here too, or they count twice forever.
    const deleted = await findDeletedActivities(getStoredActivities(), freshActivities, coveredFrom);
    if (deleted.length > 0) logger.info(`[Sync] ${deleteActivities(deleted)} ride(s) deleted in Garmin removed`);

    // Fetch RPE + feeling from per-activity detail endpoint — awaited so the AI
    // always has the complete picture before generateRecommendation() is called.
    await fetchAndStoreRecentFeedback(getStoredActivities());

    // Re-run assessment: 90-day window for ride count/duration stats,
    // but all stored activities for peak HR so older hard efforts aren't lost.
    const allStored = getStoredActivities();
    const cutoff    = new Date();
    cutoff.setDate(cutoff.getDate() - 90);
    const recentForAnalysis = allStored.filter(a =>
      a.startTime ? new Date(a.startTime) >= cutoff : true
    );
    const { lthr: realLthr, ftp: garminFtp, birthDate } = await fetchGarminThresholds();
    applyGarminFtp(garminFtp);
    applyGarminBirthDate(birthDate);
    const analysis = assessProgression(recentForAnalysis, realLthr);
    upsertAnalysis(analysis);
    // Rides that followed a saved route, recognised by track: the route card shows how it went,
    // and the coach's ride list names the route. Not awaited: it can fetch several tracks, and
    // the sync (and the plan waiting on it) must not wait for that. A regeneration that runs
    // before it finishes simply misses the route name on that ride until the next one.
    void linkRiddenRoutes();
    logger.info(`[Sync] Analysis: ${analysis.totalCyclingRides} rides (90d), peak HR ${analysis.maxRecordedHr} bpm, est. LTHR ${analysis.estimatedLthr} bpm${realLthr ? ' (from Garmin)' : ' (estimated)'}, avg ${analysis.averageRideDurationMinutes} min, FTP ${getFtp().ftp ?? 'not set'}${garminFtp ? ` (Garmin: ${garminFtp} W)` : ''}`);

    if (isFreeTrainingMode()) {
      // Free mode has no dated plan to classify against, so the inactivity clock can't be
      // driven by completed plan entries. Stamp it from the most recent ride instead —
      // otherwise auto-pause would fire on an athlete who is training perfectly well.
      const latestRide = getStoredActivities().find((a: any) => a.startTime)?.startTime?.slice(0, 10);
      if (latestRide && latestRide > (getSetting('last_plan_activity_date') ?? '')) {
        setSetting('last_plan_activity_date', latestRide);
      }
      settleFreeSuggestion();
    } else {
      // Classify completed plan entries so statuses are current before AI generation
      const stored = getStoredRecommendation();
      if (stored?.weeklyPlan) {
        const classified = classifyCompletedEntries(stored.weeklyPlan);
        if (classified.length > 0) {
          const summary = classified.map(c => `${c.date}:${c.status}`).join(', ');
          logger.info(`[Sync] Classified ${classified.length} workout(s): ${summary}`);
          classified.forEach(({ date, status }) => updatePlanEntryStatus(date, status));
          setSetting('last_plan_activity_date', localDate());
        }
      }
    }

    deleteSetting(GARMIN_SYNC_FAILED_KEY);
    return true;
  } catch (err: any) {
    logger.warn(`[Sync] Garmin activity sync failed: ${err.message}`);
    setSetting(GARMIN_SYNC_FAILED_KEY, new Date().toISOString());
    return false;
  }
};

// Pull fresh data from Garmin, merge into DB, re-run analysis
app.post('/api/activities/refresh', async (req: Request, res: Response) => {
  try {
    const isAuthenticated = await trySessionAuth();
    if (!isAuthenticated) {
      return res.status(401).json({ error: 'Not authenticated with Garmin Connect.' });
    }

    // Capture which dates were 'planned' BEFORE syncing — syncActivitiesFromGarmin()
    // calls classifyCompletedEntries() internally and flips their status to 'completed',
    // so a second call after sync would always return empty (they're no longer 'planned').
    const preSyncPlan    = getStoredRecommendation()?.weeklyPlan || [];
    const prePlannedDates = new Set(
      // auto-skipped too: classifyCompletedEntries() can now complete those (a late-arriving ride).
      preSyncPlan.filter((e: any) => e.status === 'planned' || e.status === 'auto-skipped').map((e: any) => e.date)
    );
    // Same trick for free mode: the sync calls settleFreeSuggestion() internally, which
    // flips a synced suggestion to 'completed' and thus out of getCurrentFreeSuggestion().
    const preSyncFreeId = getCurrentFreeSuggestion()?.id ?? null;
    // Row count before and after is the only honest source for "how many new rides" — the
    // upsert overwrites existing rows silently, so the Garmin payload size says nothing.
    const preSyncActivityCount = getStoredActivities().length;

    // syncActivitiesFromGarmin handles fetch → upsert → analysis → classify
    const synced = await syncActivitiesFromGarmin();
    const newCount = Math.max(0, getStoredActivities().length - preSyncActivityCount);

    // Non-blocking: trigger AI regen if any previously-planned dates are now 'completed'
    // (gated by 'instant_score_on_new_activity', default on)
    let planRegenTriggered = false;
    const stored = getStoredRecommendation();
    // Paused training is never regenerated by a sync (the auto-check and triggerAdaptiveRegen
    // decline too): the athlete's quota is not spent on a plan nobody follows.
    const instantScoringEnabled = getSetting('instant_score_on_new_activity') !== '0'
      && getSetting('training_paused') !== '1';
    // Stamped like every other regeneration, or the next hourly check still saw a stale plan
    // and generated a second time.
    const stampGenerated = () => setSetting('gemini_last_generated', new Date().toISOString());

    if (isFreeTrainingMode()) {
      // syncActivitiesFromGarmin() already settled the synced suggestion against the new
      // rides. If one just completed, regenerate so the AI scores it and hands out the
      // next session immediately instead of at the next 23h refresh.
      // Only a row that actually became 'completed' was ridden. A different current id can
      // also mean a check-in regeneration replaced it during the sync.
      const justCompleted = preSyncFreeId !== null && getFreeSuggestionById(preSyncFreeId)?.status === 'completed';
      if (preSyncFreeId !== null && justCompleted && instantScoringEnabled) {
        logger.info(`[Free] Suggestion #${preSyncFreeId} completed during sync — triggering AI re-evaluation`);
        generateFreeSuggestion().then(stampGenerated).catch((err: any) =>
          logger.warn(`[Free] Auto-regen after activity sync failed: ${err.message}`)
        );
        planRegenTriggered = true;
      } else if (preSyncFreeId !== null && justCompleted) {
        logger.info(`[Free] Suggestion #${preSyncFreeId} completed but instant scoring is disabled — skipping immediate regen`);
      }
    } else if (stored?.weeklyPlan && prePlannedDates.size > 0) {
      const newlyCompleted = stored.weeklyPlan.filter(
        (e: any) => e.status === 'completed' && prePlannedDates.has(e.date)
      );
      if (newlyCompleted.length > 0 && instantScoringEnabled) {
        logger.info(`[Gemini] ${newlyCompleted.length} newly completed workout(s) (${newlyCompleted.map((e: any) => e.date).join(', ')}) — triggering AI re-evaluation`);
        generateRecommendation(stored.weeklyPlan).then(stampGenerated).catch((err: any) =>
          logger.warn(`[Gemini] Auto-regen after activity sync failed: ${err.message}`)
        );
        planRegenTriggered = true;
      } else if (newlyCompleted.length > 0) {
        logger.info(`[Gemini] ${newlyCompleted.length} newly completed workout(s) detected but instant scoring is disabled — skipping immediate regen`);
      } else {
        logger.info('[Gemini] Activity sync: no newly completed workouts detected in current plan');
      }
    }

    const profile = await getActiveProfile();
    res.json({
      activities:        getStoredActivities(),
      analysis:          getStoredAnalysis(),
      currentProfile:    profile,
      newCount,
      planRegenTriggered,
      // The rides could not be fetched: "no new rides" would be a guess, not a fact.
      garminFailed: !synced,
    });
  } catch (error: any) {
    logger.error(`[Refresh] Error: ${JSON.stringify(error)}`);
    res.status(error.message.includes('authenticated') ? 401 : 500).json({
      error: 'Failed to refresh activities.',
      details: error.message
    });
  }
});

/**
 * Re-evaluate the plan (or free suggestion) because the athlete told us something new
 * about their own state — a ride rating, or a daily check-in.
 *
 * Non-blocking: the caller has already committed what the athlete said, and the UI polls
 * for the result. Reacting to this is the point of the app, so the only reasons not to are
 * no API key or paused training.
 *
 * Deliberately NOT gated by `instant_score_on_new_activity`. Every caller here is the
 * athlete typing something — a check-in, a ride rating — and reacting to what they just
 * told us is the product. That setting governs the *automatic* paths (a ride arriving on
 * a background sync), where the call volume is unbounded and the athlete asked for
 * nothing. It used to gate this function too, which meant unticking a box labelled
 * "Score new rides immediately" silently stopped check-ins from doing anything at all.
 *
 * In free mode this can displace a suggestion the athlete has already pushed to their
 * watch. The hourly auto-check refuses to do that on staleness alone, but reacting to how
 * someone actually feels is the point of the app, so here it goes ahead — and reports what
 * it displaced, because the Garmin workout stays on their calendar and only they can
 * remove it. Silently orphaning it would be the worst of both.
 */
interface AdaptiveRegenResult {
  regenerating: boolean;
  /** Set only when a synced free-mode workout was replaced — the athlete must be told. */
  replacedSyncedWorkout: { type: string; date: string } | null;
}

const triggerAdaptiveRegen = (context: string): AdaptiveRegenResult => {
  const none: AdaptiveRegenResult = { regenerating: false, replacedSyncedWorkout: null };

  if (!getGeminiKey()) return none;
  if (getSetting('training_paused') === '1') return none;

  const freeMode = isFreeTrainingMode();
  // Never the first plan or suggestion: that stays the athlete's explicit "Generate" click,
  // and a ride rated in Recent Rides before it would otherwise create one silently.
  if (freeMode ? !getCurrentFreeSuggestion() : !getStoredRecommendation()) return none;
  let replacedSyncedWorkout: AdaptiveRegenResult['replacedSyncedWorkout'] = null;

  if (freeMode) {
    const current = getCurrentFreeSuggestion();
    if (current?.status === 'synced' && current.syncedForDate) {
      replacedSyncedWorkout = { type: current.workoutType, date: current.syncedForDate };
      logger.warn(`[${context}] Replacing suggestion #${current.id} (${current.workoutType}) that was synced for ${current.syncedForDate} — the Garmin workout is left behind for the athlete to remove`);
    }
  }

  // afterChange: the athlete just told us something new, so a run that is already going (its
  // prompt built before this) must be followed by one that sees it.
  const regen = freeMode
    ? generateFreeSuggestion(undefined, false, { afterChange: true })
    : generateRecommendation(getStoredRecommendation()?.weeklyPlan, undefined, undefined, { afterChange: true });
  regen
    .then(() => setSetting('gemini_last_generated', new Date().toISOString()))
    .catch((err: any) => { if (!isGenerationCancelled(err)) logger.warn(`[${context}] Regen failed: ${err.message}`); });

  return { regenerating: true, replacedSyncedWorkout };
};

// ── Daily check-in ────────────────────────────────────────────────────────────
//
// The only way the athlete can say how they feel without riding. Every other signal in
// Velomate hangs off an activity, which leaves rest days — and the bad night before one —
// silent. One standing answer per day; re-submitting corrects it.

app.get('/api/checkin', (_req: Request, res: Response) => {
  res.json({
    today:   getCheckin(localDate()),
    history: getRecentCheckins(10)
  });
});

// The whole check-in history from a date, for the Trend card. /api/checkin only returns the last
// few rows, which is right for the strip and the prompt but far too short for a 1-year chart.
app.get('/api/checkins', (req: Request, res: Response) => {
  const from = typeof req.query.from === 'string' ? req.query.from : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) {
    return res.status(400).json({ error: 'from must be a date (YYYY-MM-DD).' });
  }
  res.json({ checkins: getCheckinsSince(from) });
});

app.post('/api/checkin', (req: Request, res: Response) => {
  const { feeling, note } = req.body ?? {};

  if (!Number.isInteger(feeling) || feeling < 1 || feeling > 5) {
    return res.status(400).json({ error: 'feeling must be an integer from 1 to 5.' });
  }
  if (note != null && typeof note !== 'string') {
    return res.status(400).json({ error: 'note must be a string.' });
  }

  const today   = localDate();
  const trimmed = note ? note.trim().slice(0, 200) : null;

  // Re-planning is only justified when the athlete is telling us something new. If they
  // submit the same answer again — correcting a typo, or just pressing Save twice — the
  // plan was already built on exactly this input, so regenerating would spend an API call
  // to arrive at the same place.
  const existing  = getCheckin(today);
  const unchanged = existing !== null
    && existing.feeling === feeling
    && (existing.note ?? null) === (trimmed || null);

  upsertCheckin(today, feeling, trimmed || null);
  logger.info(`[Check-in] ${today}: ${feeling}/5${trimmed ? ` — "${trimmed}"` : ''}${unchanged ? ' (unchanged)' : ''}`);

  if (unchanged) logger.info('[Check-in] Same answer as before — no re-evaluation needed');
  const regen = unchanged
    ? { regenerating: false, replacedSyncedWorkout: null }
    : triggerAdaptiveRegen('Check-in');

  res.json({ saved: true, today: getCheckin(today), history: getRecentCheckins(10), ...regen });
});

/**
 * Clear today's rating, so the plan can be generated as if the athlete never answered.
 *
 * Not the same as rating yourself Normal — that is still an answer, and the prompt weighs it.
 * Removing the line is itself new information (the plan was built on it), so this re-plans too,
 * but only when there was actually something to remove.
 */
app.delete('/api/checkin', (_req: Request, res: Response) => {
  const today   = localDate();
  const removed = deleteCheckin(today);

  if (removed) logger.info(`[Check-in] ${today} cleared — regenerating without it`);
  else         logger.info(`[Check-in] ${today} cleared, but there was nothing to clear`);

  const regen = removed
    ? triggerAdaptiveRegen('Check-in cleared')
    : { regenerating: false, replacedSyncedWorkout: null };

  res.json({ cleared: removed, today: null, history: getRecentCheckins(10), ...regen });
});

// ── Coach's view (Trend card) ─────────────────────────────────────────────────
//
// "How am I doing?", written by the coach in the same call as the plan or free suggestion (see
// review.service.ts). This only reads the last one; it changes with every regeneration.

app.get('/api/review', (_req: Request, res: Response) => {
  res.json({ review: getStoredReview() });
});

// ── Activity feedback (RPE / feeling) ─────────────────────────────────────────
//
// How the athlete's own read on a ride gets in. Until now it could only be entered on
// the watch, which made the single most important signal in the app — how the ride
// actually felt, including the toll of whatever non-cycling training preceded it —
// dependent on remembering to answer a prompt on another device.
//
// Garmin is written FIRST and the local row only follows on success, so the two can
// never silently disagree. A failed write leaves everything exactly as it was.

app.post('/api/activities/:activityId/feedback', async (req: Request, res: Response) => {
  const { activityId } = req.params;
  const { rpe, feeling } = req.body ?? {};

  const validScale = (v: any, min: number, max: number) =>
    v === null || v === undefined || (Number.isInteger(v) && v >= min && v <= max);

  if (!validScale(rpe, 1, 10)) {
    return res.status(400).json({ error: 'rpe must be an integer from 1 to 10, or null.' });
  }
  if (!validScale(feeling, 1, 5)) {
    return res.status(400).json({ error: 'feeling must be an integer from 1 to 5, or null.' });
  }
  if (rpe == null && feeling == null) {
    return res.status(400).json({ error: 'Provide rpe, feeling, or both.' });
  }

  const activity = getStoredActivities().find((a: any) => String(a.activityId) === String(activityId));
  if (!activity) return res.status(404).json({ error: 'Unknown activity.' });

  // Keep whichever value the athlete did not touch — a partial update must not blank the other.
  const rawRpe  = rpe     != null ? fromRpe(rpe)         : activity.perceivedExertion ?? null;
  const rawFeel = feeling != null ? fromFeeling(feeling) : activity.feelingAfterExercise ?? null;

  try {
    await pushActivityFeedback(String(activityId), rawRpe, rawFeel);
  } catch (error: any) {
    logger.warn(`[Feedback] Garmin rejected feedback for ${activityId}: ${error.message}`);
    return res.status(error.message.includes('authenticated') ? 401 : 502).json({
      error: 'Could not save this to Garmin, so it was not saved here either.',
      details: error.message
    });
  }

  updateActivityFeedback(String(activityId), rawRpe, rawFeel);
  logger.info(`[Feedback] Activity ${activityId}: rpe=${rpe ?? "-"}/10, feeling=${feeling ?? "-"}/5 (raw ${rawRpe ?? "-"}, ${rawFeel ?? "-"})`);

  // How a ride felt is exactly the kind of signal the plan is supposed to react to.
  const regen = triggerAdaptiveRegen('Feedback');

  res.json({ success: true, activities: getStoredActivities(), ...regen });
});

// ── Sync Workouts ─────────────────────────────────────────────────────────────

app.post('/api/sync-workouts', async (req: Request, res: Response) => {
  const { scheduleDate } = req.body;
  try {
    if (!requireMode(res, false)) return;
    const rec = getStoredRecommendation();
    const result = await syncAndScheduleWorkouts(rec?.weeklyPlan, scheduleDate);
    res.json({ success: true, ...result });
  } catch (error: any) {
    if (error instanceof NothingToSyncError) {
      return res.status(409).json({ error: error.message, details: error.message, nothingToSync: true });
    }
    res.status(error.message.includes('authenticated') ? 401 : 500).json({
      error: 'Failed to create or schedule workouts.',
      details: error.message
    });
  }
});

// ── Gemini Settings ───────────────────────────────────────────────────────────

app.get('/api/settings/gemini-key', (_req: Request, res: Response) => {
  const key           = getGeminiKey();
  const setupComplete = getSetting('setup_complete') === '1';
  const geminiModel   = getGeminiModel();

  // Preferred long ride days — read from plural key, fall back to legacy singular key
  const rawDays = getSetting('preferred_long_ride_days') || getSetting('preferred_long_ride_day') || '';
  const preferredLongRideDays = rawDays
    ? rawDays.split(',').map((d: string) => d.trim()).filter(Boolean)
    : [];

  const inactivityPauseDays = parseInt(getSetting('inactivity_pause_days') || '14', 10) || 14;
  const instantScoreOnNewActivity = getSetting('instant_score_on_new_activity') !== '0';
  // Falls back to the CSS default rather than a hardcoded name, so adding a theme is a
  // frontend-only change until someone actually picks it.
  // Guarded on read as well: a theme can be retired between versions, and a stored id with
  // no CSS block behind it would render the default while the picker showed nothing selected.
  const storedTheme = getSetting('ui_theme');
  const uiTheme = UI_THEMES.includes(storedTheme as any) ? storedTheme : 'slate';
  const mintberryUnlocked = getSetting('mintberry_unlocked') === '1';

  res.json({
    hasKey:               !!key,
    maskedKey:            key ? maskKey(key) : null,
    setupComplete,
    preferredLongRideDays,
    geminiModel,
    geminiModelFallback:  isModelFallbackEnabled(),
    geminiLastModel:      getSetting('gemini_last_model') || null,
    trendCollapsed:       getSetting('trend_collapsed') === '1',
    trendHidden:          readTrendHidden(),
    trendView:            readTrendView(),
    inactivityPauseDays,
    instantScoreOnNewActivity,
    uiTheme,
    mintberryUnlocked,
    freeTrainingMode:     isFreeTrainingMode(),
    goalEvent:            parseGoalEvent(getSetting('goal_event'))
  });
});

// Free training mode — replaces the 14-day plan with a single dateless suggestion.
// The weekly plan is left untouched in the DB so switching back restores it.
app.post('/api/settings/free-training-mode', (req: Request, res: Response) => {
  const { enabled } = req.body;
  if (typeof enabled !== 'boolean') {
    return res.status(400).json({ error: 'enabled must be a boolean.' });
  }
  setSetting('free_training_mode', enabled ? '1' : '0');
  // Free mode stamps the inactivity clock from the latest ride, however old. Without this, an
  // athlete switching after a break would be auto-paused within the hour.
  if (enabled) startInactivityClockToday();
  // Whichever mode we land in, its current output is now the stale one — clear the
  // freshness stamp so the next auto-check regenerates instead of waiting out 23h.
  setSetting('gemini_last_generated', '0');
  logger.info(`[Settings] Free training mode: ${enabled ? 'enabled' : 'disabled'}`);
  res.json({ saved: true });
});

// Multi-day preferred long ride days (replaces the old single-day endpoint)
app.post('/api/settings/preferred-long-ride-days', (req: Request, res: Response) => {
  const { days } = req.body;
  if (!Array.isArray(days)) {
    return res.status(400).json({ error: 'days must be an array.' });
  }
  const valid = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const invalid = (days as string[]).find(d => !valid.includes(d));
  if (invalid) return res.status(400).json({ error: `Invalid day: ${invalid}` });

  const value = (days as string[]).join(',');
  setSetting('preferred_long_ride_days', value);
  logger.info(`[Settings] Preferred long ride days set to: ${value || '(none)'}`);
  res.json({ saved: true });
});

app.post('/api/settings/inactivity-pause-days', (req: Request, res: Response) => {
  const { days } = req.body;
  const parsed = parseInt(days, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 365) {
    return res.status(400).json({ error: 'days must be an integer between 1 and 365.' });
  }
  setSetting('inactivity_pause_days', String(parsed));
  logger.info(`[Settings] Inactivity pause threshold set to: ${parsed} days`);
  res.json({ saved: true });
});

/**
 * Which colour theme the UI renders in.
 *
 * Validated against a list because the value is written into a `data-theme` attribute and
 * is only meaningful if a matching CSS block exists — an unknown name would silently fall
 * back to the default and look like the setting had not saved.
 */
const UI_THEMES = ['slate', 'light', 'midnight', 'mintberry'] as const;

app.post('/api/settings/theme', (req: Request, res: Response) => {
  const { theme } = req.body ?? {};
  if (!UI_THEMES.includes(theme)) {
    return res.status(400).json({ error: `theme must be one of: ${UI_THEMES.join(', ')}.` });
  }
  setSetting('ui_theme', theme);
  // Choosing it is the discovery. The flag is what keeps it listed afterwards, so the
  // athlete can switch away and back without having to find the easter egg again.
  if (theme === 'mintberry') setSetting('mintberry_unlocked', '1');
  logger.info(`[Settings] UI theme set to: ${theme}`);
  res.json({ saved: true, theme });
});

app.post('/api/settings/instant-score-on-new-activity', (req: Request, res: Response) => {
  const { enabled } = req.body;
  if (typeof enabled !== 'boolean') {
    return res.status(400).json({ error: 'enabled must be a boolean.' });
  }
  setSetting('instant_score_on_new_activity', enabled ? '1' : '0');
  logger.info(`[Settings] Instant score-on-new-activity: ${enabled ? 'enabled' : 'disabled'}`);
  res.json({ saved: true });
});

app.post('/api/settings/gemini-model', (req: Request, res: Response) => {
  const { model } = req.body;
  if (!model || typeof model !== 'string' || !model.trim()) {
    return res.status(400).json({ error: 'model is required.' });
  }
  // The settings form accepts a free-text model ID so a model released after this build —
  // or a paid-tier one — can be used without shipping an update. That makes validation here
  // mandatory rather than cosmetic: the value is interpolated into the Gemini request path,
  // so a stray '/', '?' or '..' would rewrite the endpoint instead of naming a model.
  const normalized = normalizeModelId(model);
  if (!isValidModelId(normalized)) {
    return res.status(400).json({
      error: 'Invalid model ID. Use the ID exactly as Google lists it, for example "gemini-3.8-flash".'
    });
  }
  // The last model that answered described the old choice; kept, the header read the
  // athlete's own switch as a fallback until the next plan.
  if (normalized !== getGeminiModel()) setSetting('gemini_last_model', '');
  setSetting('gemini_model', normalized);
  logger.info(`[Settings] Gemini model set to: ${normalized}`);
  res.json({ saved: true, model: normalized });
});

// What the athlete switched off on the Trend chart. Stored as JSON and re-validated on read, so
// a value written by an older or newer version can never put an unknown series in the UI.
const TREND_LINES = ['fitness', 'fatigue', 'form'];
const TREND_ROWS  = ['feel', 'plan'];
type TrendHidden = { lines: string[]; zones: number[]; rows: string[] };
const sanitizeTrendHidden = (raw: any): TrendHidden => ({
  lines: Array.isArray(raw?.lines) ? raw.lines.filter((l: any) => TREND_LINES.includes(l)) : [],
  zones: Array.isArray(raw?.zones) ? raw.zones.filter((z: any) => Number.isInteger(z) && z >= 0 && z <= 4) : [],
  rows:  Array.isArray(raw?.rows)  ? raw.rows.filter((r: any) => TREND_ROWS.includes(r)) : [],
});
const readTrendHidden = (): TrendHidden => {
  try { return sanitizeTrendHidden(JSON.parse(getSetting('trend_hidden') || '{}')); }
  catch { return sanitizeTrendHidden({}); }
};

app.post('/api/settings/trend-hidden', (req: Request, res: Response) => {
  const clean = sanitizeTrendHidden(req.body);
  setSetting('trend_hidden', JSON.stringify(clean));
  res.json({ saved: true, trendHidden: clean });
});

// How the Trend card is looked at: the range (a preset or a custom from/to) and chart vs table.
// Validated like trend_hidden: the dates land in date inputs and in the chart's date maths, so
// anything that is not a real YYYY-MM-DD is dropped rather than stored.
const TREND_RANGES = ['3m', '6m', '1y', 'custom'];
type TrendView = { range: string; from: string | null; to: string | null; table: boolean };
const isIsoDay = (v: unknown): v is string =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(new Date(v + 'T12:00:00').getTime());
const sanitizeTrendView = (raw: any): TrendView => {
  let from = isIsoDay(raw?.from) ? raw.from : null;
  let to   = isIsoDay(raw?.to)   ? raw.to   : null;
  if (from && to && from > to) [from, to] = [to, from];
  return {
    range: TREND_RANGES.includes(raw?.range) ? raw.range : '6m',
    from,
    to,
    table: raw?.table === true,
  };
};
const readTrendView = (): TrendView => {
  try { return sanitizeTrendView(JSON.parse(getSetting('trend_view') || '{}')); }
  catch { return sanitizeTrendView({}); }
};

app.post('/api/settings/trend-view', (req: Request, res: Response) => {
  const clean = sanitizeTrendView(req.body);
  setSetting('trend_view', JSON.stringify(clean));
  res.json({ saved: true, trendView: clean });
});

// The dashboard's Trend card, folded to its header row. UI state, but stored here rather
// than in localStorage: the DB is the app's single source of truth (theming is the one
// documented exception, and only as a paint-time cache).
app.post('/api/settings/trend-collapsed', (req: Request, res: Response) => {
  const { collapsed } = req.body;
  if (typeof collapsed !== 'boolean') {
    return res.status(400).json({ error: 'collapsed must be a boolean.' });
  }
  setSetting('trend_collapsed', collapsed ? '1' : '0');
  res.json({ saved: true });
});

// Opt-out: stored as '0' only when switched off, so every existing install starts with it on.
app.post('/api/settings/gemini-model-fallback', (req: Request, res: Response) => {
  const { enabled } = req.body;
  if (typeof enabled !== 'boolean') {
    return res.status(400).json({ error: 'enabled must be a boolean.' });
  }
  setSetting('gemini_model_fallback', enabled ? '1' : '0');
  logger.info(`[Settings] Automatic model fallback: ${enabled ? 'enabled' : 'disabled'}`);
  res.json({ saved: true });
});

app.post('/api/settings/gemini-key', (req: Request, res: Response) => {
  const { apiKey } = req.body;
  if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim()) {
    return res.status(400).json({ error: 'apiKey is required.' });
  }
  setSetting('gemini_api_key', apiKey.trim());
  setSetting('gemini_last_generated', '0'); // force regen on next check
  logger.info(`[Gemini] API key saved (${maskKey(apiKey.trim())}) — will generate plan on next check`);
  res.json({ saved: true });
});

app.delete('/api/settings/gemini-key', (_req: Request, res: Response) => {
  setSetting('gemini_api_key', '');
  logger.info('[Gemini] API key removed');
  res.json({ removed: true });
});

app.post('/api/settings/setup-complete', (_req: Request, res: Response) => {
  setSetting('setup_complete', '1');
  logger.info('[Setup] Setup marked complete — user confirmed HR profile');
  res.json({ saved: true });
});

app.get('/api/settings/training-goals', (_req: Request, res: Response) => {
  res.json({ goals: getSetting('user_goals') || '' });
});

app.post('/api/settings/training-goals', (req: Request, res: Response) => {
  const { goals } = req.body;
  if (typeof goals !== 'string') {
    return res.status(400).json({ error: 'goals must be a string.' });
  }
  setSetting('user_goals', goals.slice(0, 500));
  logger.info('[Settings] Training goals updated');
  res.json({ saved: true });
});

// The goal event: { name, date } sets it, { goalEvent: null } clears it. A change re-plans
// (a human set it), so the plan does not wait up to a day to learn about a race next week.
app.post('/api/settings/goal-event', (req: Request, res: Response) => {
  const raw = req.body?.goalEvent;
  const before = getSetting('goal_event') || null;
  let next: string | null = null;
  if (raw !== null && raw !== undefined) {
    const goal = sanitizeGoalEvent(raw);
    if (!goal) return res.status(400).json({ error: 'A goal event needs a name and a valid date.' });
    const today = localDate();
    if (!goalStatus(goal, today) || daysBetween(today, goal.date) < 0) {
      return res.status(400).json({ error: 'The event date has already passed.' });
    }
    if (daysBetween(today, goal.date) > GOAL_MAX_DAYS_AHEAD) {
      return res.status(400).json({ error: 'The event date is more than two years away.' });
    }
    next = JSON.stringify(goal);
  }
  if (next === before) return res.json({ goalEvent: parseGoalEvent(next), regenerating: false, replacedSyncedWorkout: null });
  if (next) setSetting('goal_event', next); else deleteSetting('goal_event');
  logger.info(`[Settings] Goal event ${next ? `set: ${next}` : 'cleared'}`);
  res.json({ goalEvent: parseGoalEvent(next), ...triggerAdaptiveRegen('Goal event') });
});

// ── Training pause ────────────────────────────────────────────────────────────

app.post('/api/training/pause', (req: Request, res: Response) => {
  const { reason } = req.body;
  const pausedSince = new Date().toISOString();
  setSetting('training_paused', '1');
  setSetting('paused_since', pausedSince);
  setSetting('pause_reason', reason || '');
  logger.info(`[Training] Paused — since ${pausedSince}${reason ? `, reason: ${reason}` : ''}`);
  res.json({ paused: true, pausedSince, pauseReason: reason || '' });
});

app.post('/api/training/resume', async (req: Request, res: Response) => {
  const pausedSince = getSetting('paused_since') || '';
  const pauseReason = getSetting('pause_reason') || '';

  // Count rides during the pause period to pass context to AI
  let activitiesCount = 0;
  if (pausedSince) {
    // startTime is Garmin's local time ("YYYY-MM-DD HH:MM:SS"); pausedSince is a UTC ISO
    // stamp. Compare both as local time, or rides on the pause day itself are missed.
    const pausedSinceLocal = localDateTime(new Date(pausedSince));
    const allActs = getStoredActivities();
    activitiesCount = allActs.filter(a =>
      a.startTime && normalizeStartTime(a.startTime) >= pausedSinceLocal
    ).length;
    rememberPauseWindow(localDate(new Date(pausedSince)), localDate());
  }

  // Clear pause flags first so AI generation can proceed
  setSetting('training_paused', '');
  setSetting('paused_since', '');
  setSetting('pause_reason', '');
  // Reset the inactivity clock — the 14-day counter starts fresh from today
  setSetting('last_plan_activity_date', localDate());
  logger.info(`[Training] Resumed — was paused since ${pausedSince || 'unknown'}, ${activitiesCount} ride(s) during pause`);

  // Non-blocking: sync fresh activities, then regenerate with pause context — a plan, or in
  // free mode a single suggestion calibrated to the time off. The athlete sees the
  // pre-pause plan/suggestion immediately (via fetchCached) and the frontend polls for the
  // fresh one, rather than waiting on the Gemini round trip here.
  const key = getGeminiKey();
  if (key) {
    (async () => {
      try {
        await syncActivitiesFromGarmin();
        // Local date, like the pause window above (slice(0, 10) of the UTC stamp gave the day
        // before for a pause started just after midnight).
        const pauseCtx = pausedSince
          ? { pausedSince: localDate(new Date(pausedSince)), pauseReason: pauseReason || undefined, activitiesCount }
          : undefined;
        // afterChange: a generation already running started before the resume and knows
        // nothing of the pause; joining it dropped the pause context.
        if (isFreeTrainingMode()) {
          await generateFreeSuggestion(pauseCtx, false, { afterChange: true });
        } else {
          const current = getStoredRecommendation();
          await generateRecommendation(current?.weeklyPlan, pauseCtx, undefined, { afterChange: true });
        }
        setSetting('gemini_last_generated', new Date().toISOString());
      } catch (err: any) {
        logger.warn(`[Training] Resume: plan regen failed: ${err.message}`);
      }
    })();
  }

  res.json({ resumed: true, regenerating: !!key });
});

// ── Recommendation ────────────────────────────────────────────────────────────

app.get('/api/recommendation', (_req: Request, res: Response) => {
  const key = getGeminiKey();
  if (!key) return res.json({ notConfigured: true });

  // Training paused — return paused state
  if (getSetting('training_paused') === '1') {
    return res.json({
      paused:      true,
      pausedSince: getSetting('paused_since') || '',
      pauseReason: getSetting('pause_reason') || ''
    });
  }

  const rec = getStoredRecommendation();
  if (!rec) return res.json({ noData: true });

  const ageMs = Date.now() - new Date(rec.generatedAt).getTime();
  const stale = ageMs > 23 * 60 * 60 * 1000;

  // Truthful answer to "is a new plan on its way?" — previously the frontend could only
  // guess by polling for a changed generatedAt on every dashboard mount.
  res.json({ ...rec, stale, regenerating: isGenerationInFlight() });
});

/** Extract the human-readable message from a Gemini API error response. */
const geminiErrorMessage = (error: any): string =>
  error.response?.data?.error?.message || error.message || 'Unknown error';

/** Map an error from Gemini/axios to a structured HTTP response. */
const handleGeminiError = (res: Response, error: any, context: string): void => {
  if (error.message === 'GEMINI_KEY_NOT_CONFIGURED') {
    res.status(400).json({ error: 'Gemini API key not configured.' });
    return;
  }
  const httpStatus = error.response?.status;
  if (httpStatus === 429) {
    const msg = geminiErrorMessage(error);
    logger.warn(`[Gemini] ${context}: 429 — ${msg}`);
    res.status(429).json({ error: 'Gemini quota exceeded.', details: msg });
    return;
  }
  const msg = geminiErrorMessage(error);
  logger.error(`[Gemini] ${context}: ${msg}`);
  res.status(500).json({ error: 'Failed to generate recommendation. Check if the API key is correctly set.', details: msg });
};

app.post('/api/recommendation/refresh', async (req: Request, res: Response) => {
  try {
    if (!requireMode(res, false)) return;
    if (getSetting('training_paused') === '1') {
      return res.status(403).json({ error: 'Training is paused. Resume training before refreshing the plan.' });
    }
    // Always sync activities first so the AI works with current ride data
    await syncActivitiesFromGarmin();

    const current = getStoredRecommendation();
    if (current) {
      const planSummary = current.weeklyPlan.map((e: any) => `${e.date}:${e.type}[${e.status}]`).join(' ');
      logger.info(`[Gemini] Manual refresh requested — current plan: ${planSummary}`);
      // Non-blocking: there's already a plan to show, so don't make the athlete wait on the
      // Gemini round trip — return the current plan immediately and let the AI's refreshed
      // read arrive in the background (frontend polls, same pattern as the sync auto-regen).
      generateRecommendation(current.weeklyPlan)
        .then(() => setSetting('gemini_last_generated', new Date().toISOString()))
        .catch((err: any) => { if (!isGenerationCancelled(err)) logger.warn(`[Gemini] Manual refresh regen failed: ${err.message}`); });
      res.json({ ...current, regenerating: true });
      return;
    }

    // First-ever plan: nothing to show yet, so this one has to block.
    logger.info('[Gemini] Manual refresh requested — no existing plan');
    const result = await generateRecommendation(current?.weeklyPlan);
    setSetting('gemini_last_generated', new Date().toISOString());
    // The inactivity clock starts with the first plan, as it does for free mode's first
    // suggestion. Without it auto-pause fell back to gemini_last_generated, which every daily
    // regeneration moves forward, so an athlete who never rode a plan was never paused.
    startInactivityClockToday();
    res.json(result);
  } catch (error: any) {
    handleGeminiError(res, error, 'Refresh error');
  }
});

/** Stop the plan update that is running: nothing is written and the plan on screen stays. */
app.post('/api/recommendation/cancel', (_req: Request, res: Response) => {
  if (!requireMode(res, false)) return;
  res.json({ cancelled: cancelGeneration('plan') });
});

app.post('/api/recommendation/skip-today', async (req: Request, res: Response) => {
  try {
    if (!requireMode(res, false)) return;
    if (getSetting('training_paused') === '1') {
      return res.status(403).json({ error: 'Training is paused. Resume training before making changes.' });
    }
    // Sync first so the AI sees the latest rides before re-planning
    await syncActivitiesFromGarmin();

    const today = localDate();
    const date = (req.body?.date && /^\d{4}-\d{2}-\d{2}$/.test(req.body.date)) ? req.body.date : today;
    const stored = getStoredRecommendation();
    const entry = stored?.weeklyPlan?.find((e: any) => e.date === date);
    if (!entry) return res.status(404).json({ error: 'That day is not in the current plan.' });
    if (entry.type === 'Rest') return res.status(400).json({ error: 'A rest day has no workout to skip.' });
    // Checked after the sync: a ride that just came in may have completed this day, and a
    // skip must not overwrite that.
    if (entry.status !== 'planned') {
      return res.status(409).json({ error: entry.status === 'completed'
        ? 'This workout is already done: a ride on that day just came in from Garmin.'
        : 'This day is no longer planned.' });
    }
    logger.info(`[Gemini] Skip: marking ${date} as skipped (was: ${entry.type} [${entry.status}])`);
    updatePlanEntryStatus(date, 'skipped');
    const updated = getStoredRecommendation();

    // Non-blocking: the skip is already committed — return it right away and let the AI's
    // re-plan of the rest of the week arrive in the background.
    generateRecommendation(updated?.weeklyPlan, undefined, undefined, { afterChange: true })
      .then(() => setSetting('gemini_last_generated', new Date().toISOString()))
      .catch((err: any) => logger.warn(`[Plan] Skip-today regen failed (skip already committed): ${err.message}`));
    res.json({ ...updated, regenerating: true });
  } catch (error: any) {
    handleGeminiError(res, error, 'Skip-today error');
  }
});

app.post('/api/recommendation/reschedule', async (req: Request, res: Response) => {
  try {
    if (!requireMode(res, false)) return;
    if (getSetting('training_paused') === '1') {
      return res.status(403).json({ error: 'Training is paused. Resume training before making changes.' });
    }
    const { fromDate, toDate } = req.body;
    if (!fromDate || !toDate) {
      return res.status(400).json({ error: 'fromDate and toDate are required.' });
    }
    if (fromDate === toDate) {
      return res.status(400).json({ error: 'fromDate and toDate must be different.' });
    }

    // Sync first so the AI re-plans with current ride data
    await syncActivitiesFromGarmin();

    // Only planned days move (as the UI offers them). Checked after the sync: a ride that just
    // came in may have completed one of them, and moving it would carry the ride's score along.
    const planNow = getStoredRecommendation()?.weeklyPlan ?? [];
    const notPlanned = [fromDate, toDate]
      .map(d => planNow.find((e: any) => e.date === d))
      .find((e: any) => e && e.status !== 'planned');
    if (notPlanned) {
      return res.status(409).json({ error: notPlanned.status === 'completed'
        ? 'One of these days is already done: a ride on that day just came in from Garmin.'
        : 'One of these days is no longer planned.' });
    }

    const swapped = swapPlanEntryDates(fromDate, toDate);
    if (!swapped) {
      return res.status(404).json({ error: 'One or both dates not found in the current plan.' });
    }

    logger.info(`[Plan] Rescheduled: swapped ${fromDate} ↔ ${toDate}`);

    // Re-evaluate with the updated plan so the AI adjusts the rest of the week
    const updated = getStoredRecommendation();

    // If today was one of the swapped dates, pin its new type so the AI cannot override it.
    const today = localDate();
    const pinnedTodayType = (fromDate === today || toDate === today)
      ? updated?.weeklyPlan?.find((e: any) => e.date === today)?.type
      : undefined;
    if (pinnedTodayType) logger.info(`[Plan] Pinning today's type to "${pinnedTodayType}" after reschedule`);

    // Non-blocking: the swap is already committed — return it immediately, so the UI
    // reflects the move without waiting on the Gemini round trip. AI re-evaluation of the
    // week arrives in the background.
    generateRecommendation(updated?.weeklyPlan, undefined, pinnedTodayType, { afterChange: true })
      .then(() => setSetting('gemini_last_generated', new Date().toISOString()))
      .catch((err: any) => logger.warn(`[Plan] Reschedule regen failed (swap already committed): ${err.message}`));
    res.json({ ...updated, regenerating: true });
  } catch (error: any) {
    handleGeminiError(res, error, 'Reschedule error');
  }
});

// ── Free training ─────────────────────────────────────────────────────────────
// The free-mode counterpart of /api/recommendation*: one dateless suggestion instead of
// a 14-day plan. Same state shapes (notConfigured / paused / stale) so the frontend can
// reuse the recommendation card's states, and the same "first one needs a user action"
// invariant — the auto-check never creates the very first suggestion.

/** How long a suggestion stays fresh before the UI marks it stale — matches the plan. */
const FREE_STALE_MS = 23 * 60 * 60 * 1000;

/**
 * Rows sent to the frontend, which only uses them for the execution scores shown on rides
 * in Recent Rides. Deliberately generous: replaced suggestions — one per check-in or new
 * ride — would otherwise crowd the scored ones out of a short window. The prompt reads its
 * own depth.
 */
const FREE_UI_HISTORY_DEPTH = 30;

const freeTrainingPayload = () => {
  const suggestion = getCurrentFreeSuggestion();
  // Between a dismiss and its replacement there is briefly no current suggestion. Saying
  // whether one is being generated lets the UI keep waiting instead of reading it as failure.
  if (!suggestion) return { noSuggestion: true, regenerating: isGenerationInFlight() };
  const ageMs = Date.now() - new Date(suggestion.generatedAt).getTime();
  return {
    suggestion,
    history:      getFreeSuggestionHistory(FREE_UI_HISTORY_DEPTH),
    stale:        ageMs > FREE_STALE_MS,
    regenerating: isGenerationInFlight()
  };
};

app.get('/api/free-training', (_req: Request, res: Response) => {
  if (!getGeminiKey()) return res.json({ notConfigured: true });
  if (!requireMode(res, true)) return;

  if (getSetting('training_paused') === '1') {
    return res.json({
      paused:      true,
      pausedSince: getSetting('paused_since') || '',
      pauseReason: getSetting('pause_reason') || ''
    });
  }

  res.json(freeTrainingPayload());
});

/**
 * A dismissed suggestion whose replacement is still being generated. Cancelling that run puts
 * it back: the athlete stopped the change, so the suggestion they had is theirs again.
 */
let pendingDismissal: { id: number; status: 'open' | 'synced' } | null = null;

/**
 * Stop the update that is running (refresh, dismiss, check-in, rating, automatic): nothing is
 * written and the suggestion on screen stays. After a dismiss, the dismissed one comes back.
 */
app.post('/api/free-training/cancel', (_req: Request, res: Response) => {
  if (!requireMode(res, true)) return;
  const cancelled = cancelGeneration('free');
  if (pendingDismissal && !getCurrentFreeSuggestion()) {
    restoreDismissedFreeSuggestion(pendingDismissal.id, pendingDismissal.status);
    logger.info(`[Free] Dismissal of #${pendingDismissal.id} undone: its replacement was cancelled`);
  }
  pendingDismissal = null;
  res.json({ cancelled });
});

/** Force a new suggestion. Also used for "generate my first suggestion". */
app.post('/api/free-training/refresh', async (_req: Request, res: Response) => {
  try {
    if (!requireMode(res, true)) return;
    if (getSetting('training_paused') === '1') {
      return res.status(403).json({ error: 'Training is paused. Resume training before asking for a new suggestion.' });
    }
    // Always sync first so the AI judges recovery on current ride data — and so a synced
    // suggestion the athlete has since ridden is settled (and therefore scorable) first.
    await syncActivitiesFromGarmin();

    const current = getCurrentFreeSuggestion();
    logger.info(`[Free] Refresh requested — current: ${current ? `#${current.id} ${current.workoutType} [${current.status}]` : 'none'}`);

    if (current) {
      // Non-blocking: there's already a suggestion to show — return it immediately
      // (marked regenerating) and let the frontend poll for the replacement.
      generateFreeSuggestion(undefined, true, { afterChange: true })
        .then(() => setSetting('gemini_last_generated', new Date().toISOString()))
        .catch((err: any) => { if (!isGenerationCancelled(err)) logger.warn(`[Free] Refresh regen failed: ${err.message}`); });
      res.json({ ...freeTrainingPayload(), regenerating: true });
      return;
    }

    // First-ever suggestion: nothing to show yet, so this one has to block.
    startInactivityClockToday();
    await generateFreeSuggestion(undefined, true);
    setSetting('gemini_last_generated', new Date().toISOString());
    res.json(freeTrainingPayload());
  } catch (error: any) {
    handleGeminiError(res, error, 'Free training refresh error');
  }
});

/**
 * "Not this one" — explicitly reject the current suggestion and ask for another.
 * Recorded as 'dismissed' rather than the plain 'superseded' a refresh produces, so the
 * AI can tell a rejected suggestion apart from one that was simply replaced by a newer read
 * of the same data, and stop offering workouts this athlete keeps turning down.
 */
app.post('/api/free-training/dismiss', async (_req: Request, res: Response) => {
  try {
    if (!requireMode(res, true)) return;
    if (getSetting('training_paused') === '1') {
      return res.status(403).json({ error: 'Training is paused. Resume training before making changes.' });
    }
    if (!getCurrentFreeSuggestion()) {
      return res.status(404).json({ error: 'No current suggestion to dismiss.' });
    }

    await syncActivitiesFromGarmin();

    // Re-read after the sync: it may have matched a ride to this suggestion and marked it
    // completed. A completed suggestion must not be overwritten as dismissed — the athlete
    // actually did it, and that ride still needs to be scored.
    const current = getCurrentFreeSuggestion();
    if (current) {
      pendingDismissal = current.status === 'synced' ? { id: current.id, status: 'synced' } : { id: current.id, status: 'open' };
      markFreeSuggestionDismissed(current.id);
      logger.info(`[Free] Suggestion #${current.id} (${current.workoutType}) dismissed by athlete — generating a replacement`);

      // Non-blocking: return the just-dismissed suggestion immediately so there's still
      // something on screen while the AI picks a replacement in the background. Built from
      // `current` (already in hand) rather than re-querying — the instant it's marked
      // dismissed, getCurrentFreeSuggestion()/freeTrainingPayload() would report none at all.
      generateFreeSuggestion(undefined, false, { afterChange: true })
        .then(() => { pendingDismissal = null; setSetting('gemini_last_generated', new Date().toISOString()); })
        .catch((err: any) => {
          if (isGenerationCancelled(err)) return;   // /api/free-training/cancel puts the suggestion back
          pendingDismissal = null;
          logger.warn(`[Free] Dismiss regen failed (dismissal already committed): ${err.message}`);
        });
      res.json({ suggestion: current, history: getFreeSuggestionHistory(FREE_UI_HISTORY_DEPTH), stale: true, regenerating: true });
      return;
    }

    // Rare edge case: the sync matched a ride to this suggestion before the athlete's
    // dismiss landed, so there's nothing sensible to show as "current" — this one blocks.
    logger.info('[Free] Dismiss: suggestion was completed by a ride during the sync — generating the next one instead');
    await generateFreeSuggestion();
    setSetting('gemini_last_generated', new Date().toISOString());
    res.json(freeTrainingPayload());
  } catch (error: any) {
    handleGeminiError(res, error, 'Free training dismiss error');
  }
});

/**
 * Upload + schedule the current suggestion on Garmin.
 * The date the button is pressed becomes the workout's date — in the name and on the
 * calendar — which is the only date a free suggestion ever gets, and what makes it
 * traceable afterwards.
 */
app.post('/api/free-training/sync', async (_req: Request, res: Response) => {
  try {
    if (!requireMode(res, true)) return;

    const current = getCurrentFreeSuggestion();
    if (!current) return res.status(404).json({ error: 'No current suggestion to sync.' });
    if (current.workoutType === 'Rest') {
      return res.status(400).json({ error: 'This suggestion is a rest day, so there is no workout to sync.' });
    }

    const pressedOn = localDate();
    const result    = await syncFreeWorkout(current.workoutType, current.structure, pressedOn);
    markFreeSuggestionSynced(current.id, pressedOn);
    logger.info(`[Free] Suggestion #${current.id} (${current.workoutType}) synced to Garmin for ${pressedOn}`);

    res.json({ success: true, ...result, ...freeTrainingPayload() });
  } catch (error: any) {
    res.status(error.message.includes('authenticated') ? 401 : 500).json({
      error: 'Failed to create or schedule the workout.',
      details: error.message
    });
  }
});

// ── Debug — raw Garmin activity fields (discover perceivedExertion / feeling) ─
// Hit GET /api/debug/raw-activity after syncing to inspect both the list AND detail
// API responses and find the exact field names for RPE + post-ride feeling.
app.get('/api/debug/raw-activity', async (_req: Request, res: Response) => {
  try {
    const isAuthenticated = await trySessionAuth();
    if (!isAuthenticated) return res.status(401).json({ error: 'Not authenticated.' });
    const client = getGarminClient();
    const acts   = await client.getActivities(0, 10);
    const cycling = acts.filter((a: any) => {
      const t = (a.activityType?.typeKey || '').toLowerCase();
      return t.includes('cycl') || t.includes('bik');
    });
    const first = cycling[0] ?? acts[0];
    if (!first) return res.json({ message: 'No activities found' });

    // ── 1. List-endpoint fields ──────────────────────────────────────────────
    const listFields: Record<string, any> = {};
    for (const [k, v] of Object.entries(first as object)) {
      if (v != null) listFields[k] = v;
    }

    // ── 2. Detail endpoint — may contain perceivedExertion when list does not ─
    let detailFields: Record<string, any> = {};
    let detailSummaryDTO: Record<string, any> = {};
    try {
      const detail = await client.getActivity({ activityId: (first as any).activityId }) as any;
      for (const [k, v] of Object.entries(detail)) {
        if (v != null && typeof v !== 'object') detailFields[k] = v;
      }
      // summaryDTO contains additional stats
      if (detail.summaryDTO) {
        for (const [k, v] of Object.entries(detail.summaryDTO as object)) {
          if (v != null) detailSummaryDTO[k] = v;
        }
      }
    } catch (e: any) {
      detailFields = { error: `getActivity failed: ${e.message}` };
    }

    const TARGET_FIELDS = ['perceivedExertion', 'feelingAfterExercise', 'activityFeedback',
                           'userTrainingFeedback', 'feedbackPhrase', 'trainingFeedback',
                           'effort', 'effortFeedback', 'perceivedEffort'];

    res.json({
      activityName:         (first as any).activityName,
      activityId:           (first as any).activityId,
      // Quick scan — what we care about across both sources
      targetFieldsInList:   Object.fromEntries(TARGET_FIELDS.map(f => [f, listFields[f] ?? '(absent)'])),
      targetFieldsInDetail: Object.fromEntries(TARGET_FIELDS.map(f => [f, detailFields[f] ?? detailSummaryDTO[f] ?? '(absent)'])),
      // Full dumps for discovering any other relevant field names
      listNonNullFields:    listFields,
      detailNonNullScalars: detailFields,
      detailSummaryDTO,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ── Debug — raw Garmin HR/zone data (discover real LTHR / zone boundaries) ────
// Hit GET /api/debug/garmin-hr-data to inspect userData + an activity detail for
// any field that could give us the athlete's REAL LTHR or zone boundaries,
// instead of Velomate's own guessed ×0.88 estimate.
app.get('/api/debug/garmin-hr-data', async (_req: Request, res: Response) => {
  try {
    const isAuthenticated = await trySessionAuth();
    if (!isAuthenticated) return res.status(401).json({ error: 'Not authenticated.' });

    const client = getGarminClient();
    const token  = (client.client as any).oauth2Token?.access_token;
    if (!token) return res.status(401).json({ error: 'No active Garmin session token.' });

    // ── 1. User settings — may contain lactateThresholdHeartRate / maxHrBpm ──
    let userData: Record<string, any> = {};
    let userSettingsError: string | null = null;
    try {
      const settingsRes = await axios.get('https://connectapi.garmin.com/userprofile-service/userprofile/user-settings/', {
        headers: { Authorization: `Bearer ${token}` }
      });
      userData = settingsRes.data?.userData ?? {};
    } catch (e: any) {
      userSettingsError = e.message;
    }

    // ── 2. Activity detail — may contain a zones/boundary array ──────────────
    const acts = await client.getActivities(0, 10);
    const cycling = acts.filter((a: any) => {
      const t = (a.activityType?.typeKey || '').toLowerCase();
      return t.includes('cycl') || t.includes('bik');
    });
    const first = cycling[0] ?? acts[0];

    let activityDetail: any = null;
    let activityDetailError: string | null = null;
    if (first) {
      try {
        activityDetail = await client.getActivity({ activityId: (first as any).activityId });
      } catch (e: any) {
        activityDetailError = e.message;
      }
    }

    // Scan both payloads for any key that looks zone/boundary/threshold related.
    const scanForZoneKeys = (obj: any, path = ''): Record<string, any> => {
      const hits: Record<string, any> = {};
      if (!obj || typeof obj !== 'object') return hits;
      for (const [k, v] of Object.entries(obj)) {
        const fullPath = path ? `${path}.${k}` : k;
        if (/zone|boundary|threshold|lthr|lactate/i.test(k)) {
          hits[fullPath] = v;
        }
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          Object.assign(hits, scanForZoneKeys(v, fullPath));
        } else if (Array.isArray(v)) {
          v.forEach((item, i) => Object.assign(hits, scanForZoneKeys(item, `${fullPath}[${i}]`)));
        }
      }
      return hits;
    };

    res.json({
      userSettingsError,
      activityDetailError,
      activityId:            first ? (first as any).activityId : null,
      userDataFull:           userData,
      zoneRelatedInUserData:  scanForZoneKeys(userData),
      zoneRelatedInActivity:  scanForZoneKeys(activityDetail),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ── Debug — raw Garmin power/FTP data (confirm field names after a power-meter ride) ──
// The NP / 20-minute / FTP field names Velomate reads are Garmin's documented ones, not yet
// confirmed against this account. This dumps every power-related key from the newest ride
// with power (list summary and detail), the user settings and the biometric FTP endpoint,
// next to what Velomate actually parsed from them.
app.get('/api/debug/garmin-power-data', async (_req: Request, res: Response) => {
  try {
    const isAuthenticated = await trySessionAuth();
    if (!isAuthenticated) return res.status(401).json({ error: 'Not authenticated.' });

    const client = getGarminClient();
    const isPowerKey = (k: string) => /power|ftp|tss|trainingStress|intensityFactor|watt/i.test(k);
    const scan = (obj: any, path = '', depth = 0): Record<string, any> => {
      const hits: Record<string, any> = {};
      if (!obj || typeof obj !== 'object' || depth > 5) return hits;
      for (const [k, v] of Object.entries(obj)) {
        const fullPath = path ? `${path}.${k}` : k;
        if (isPowerKey(k) && (v == null || typeof v !== 'object')) hits[fullPath] = v;
        if (v && typeof v === 'object') Object.assign(hits, scan(v, fullPath, depth + 1));
      }
      return hits;
    };
    const safe = async (fn: () => Promise<any>) => {
      try { return { data: await fn(), error: null }; } catch (e: any) { return { data: null, error: e.message }; }
    };

    const acts = await client.getActivities(0, 50);
    const ride = acts.find((a: any) => {
      const t = (a.activityType?.typeKey || '').toLowerCase();
      return (t.includes('cycl') || t.includes('bik')) && (a.avgPower ?? 0) > 0;
    }) as any;

    const settings  = await safe(() => garminApi('/userprofile-service/userprofile/user-settings/'));
    const biometric = await safe(() => garminApi('/biometric-service/biometric/latestFunctionalThresholdPower/CYCLING'));
    const detail    = ride ? await safe(() => client.getActivity({ activityId: ride.activityId })) : null;

    res.json({
      rideWithPower:       ride ? { activityId: ride.activityId, name: ride.activityName, date: ride.startTimeLocal } : null,
      powerInListSummary:  ride ? scan(ride) : null,
      powerInDetail:       detail ? (detail.error ?? scan(detail.data)) : null,
      powerInUserSettings: settings.error ?? scan(settings.data?.userData),
      biometricFtp:        biometric.error ?? biometric.data,
      parsed: {
        ftpFromUserSettings: findFtpInPayload(settings.data?.userData),
        ftpFromBiometric:    findFtpInPayload(biometric.data),
        ...getPowerProfile(),
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ── Gemini Auto-check (hourly) ────────────────────────────────────────────────

const logAutoCheckState = () => {
  const stored    = getStoredRecommendation();
  const lastGenStr = getSetting('gemini_last_generated');
  const ageMs     = Date.now() - (lastGenStr && lastGenStr !== '0' ? new Date(lastGenStr).getTime() : 0);
  const ageHours  = (ageMs / 3600000).toFixed(1);

  if (isFreeTrainingMode()) {
    const s = getCurrentFreeSuggestion();
    logger.info(`[Free] Auto-check state: ${s ? `#${s.id} ${s.workoutType} [${s.status}]${s.syncedForDate ? ` synced for ${s.syncedForDate}` : ''}` : 'no suggestion in DB'}, age ${ageHours}h`);
    return;
  }

  if (!stored) {
    logger.info(`[Gemini] Auto-check state: no plan in DB, last_generated=${lastGenStr ?? 'never'}`);
    return;
  }

  const planLine = stored.weeklyPlan
    .map((e: any) => `${e.date}:${e.type[0]}[${e.status[0]}]`)
    .join(' ');
  logger.info(`[Gemini] Auto-check state: plan age ${ageHours}h, fatigue=${stored.loadAssessment?.fatigue ?? '?'}`);
  logger.info(`[Gemini] Plan: ${planLine}`);
};

/**
 * Auto-pause after N consecutive days without any completed workout (default 14,
 * user-configurable). Reference date: last completed workout, or if never, the plan
 * creation date. This naturally handles "plan not yet started" — a brand-new plan won't
 * reach N days yet. Shared by both modes; in free mode the reference date is stamped from
 * the athlete's most recent ride instead of a completed plan entry.
 * Returns true when it paused, meaning the caller should stop.
 */
/**
 * Finished pauses, as local date ranges. The auto-skip check runs after a resume, when
 * paused_since has already been cleared, and the plan keeps 14 days of history, so without
 * these every planned day inside a declared pause became 'auto-skipped' the hour after resuming.
 */
const PAUSE_WINDOWS_KEPT = 5;
const getPauseWindows = (): Array<{ from: string; to: string }> => {
  try {
    const v = JSON.parse(getSetting('pause_windows') || '[]');
    return Array.isArray(v) ? v.filter(w => typeof w?.from === 'string' && typeof w?.to === 'string') : [];
  } catch { return []; }
};
const rememberPauseWindow = (from: string, to: string): void => {
  setSetting('pause_windows', JSON.stringify([...getPauseWindows(), { from, to }].slice(-PAUSE_WINDOWS_KEPT)));
};
/** The resume day itself is not inside the pause: it can be planned and missed as usual. */
const isInPastPause = (date: string): boolean =>
  getPauseWindows().some(w => date >= w.from && date < w.to);

/** Restart the inactivity clock today, never moving it backwards. */
const startInactivityClockToday = (): void => {
  const today = localDate();
  if ((getSetting('last_plan_activity_date') ?? '') < today) setSetting('last_plan_activity_date', today);
};

const maybeAutoPause = (): boolean => {
  const inactivityThreshold = parseInt(getSetting('inactivity_pause_days') || '14', 10) || 14;
  const lastActivity = getSetting('last_plan_activity_date');
  const refDate      = lastActivity ?? getSetting('gemini_last_generated');
  if (!refDate || refDate === '0') return false;

  const daysSince = Math.floor((Date.now() - new Date(refDate).getTime()) / 86_400_000);
  if (daysSince < inactivityThreshold) return false;

  setSetting('training_paused', '1');
  setSetting('paused_since', new Date().toISOString());
  setSetting('pause_reason', `Automatically paused after ${inactivityThreshold} days without any training activity.`);
  logger.info(`[Gemini] Auto-check: auto-pausing — ${daysSince} days without activity (threshold: ${inactivityThreshold}, ref: ${refDate})`);
  return true;
};

/**
 * Free-mode auto-check. Mirrors the plan flow minus everything date-bound: there are no
 * days to auto-skip, only a synced suggestion that may since have been ridden. Like the
 * plan, it never creates the FIRST suggestion — that stays a deliberate user action.
 */
const runFreeAutoCheck = async () => {
  const preSyncId = getCurrentFreeSuggestion()?.id ?? null;

  logger.info('[Free] Auto-check: syncing activities from Garmin before evaluation…');
  const synced = await syncActivitiesFromGarmin();   // settles a synced suggestion against new rides

  const current = getCurrentFreeSuggestion();
  // Only a row that actually became 'completed' was ridden; a check-in regeneration that ran
  // during the sync also changes the current id (see /api/activities/refresh).
  const justCompleted = preSyncId !== null && getFreeSuggestionById(preSyncId)?.status === 'completed';
  const instantScoringEnabled = getSetting('instant_score_on_new_activity') !== '0';

  if (justCompleted && instantScoringEnabled) {
    logger.info(`[Free] Auto-check: suggestion #${preSyncId} was ridden — generating the next one and scoring it`);
    await generateFreeSuggestion();
    setSetting('gemini_last_generated', new Date().toISOString());
    return;
  }

  if (!current && !justCompleted) {
    logger.info('[Free] Auto-check: no suggestion yet — waiting for the athlete to ask for their first one');
    return;
  }

  // After the "nothing yet" check: pausing an athlete who has no suggestion pauses nothing,
  // and greeted a returning rider with "paused" before they had asked for anything.
  // Only on fresh ride data, for the same reason as the plan's auto-skips (see runGeminiAutoCheck).
  if (synced && maybeAutoPause()) return;

  // A synced suggestion is already sitting on the athlete's watch, waiting to be ridden —
  // and in free mode "whenever suits you" may well be several days out. Replacing it on
  // staleness alone would mark it not-ridden and orphan the Garmin workout, so leave it
  // alone until a ride matches it or the athlete asks for something else themselves.
  // The inactivity auto-pause above is what stops this from waiting forever.
  if (current?.status === 'synced') {
    logger.info(`[Free] Auto-check: suggestion #${current.id} is synced for ${current.syncedForDate} and not yet ridden — leaving it in place`);
    return;
  }

  const lastGenStr = getSetting('gemini_last_generated');
  const ageMs      = Date.now() - (lastGenStr && lastGenStr !== '0' ? new Date(lastGenStr).getTime() : 0);
  if (ageMs > 23 * 60 * 60 * 1000) {
    logger.info(`[Free] Auto-check: regenerating — suggestion is ${(ageMs / 3600000).toFixed(1)}h old (> 23h)`);
    await generateFreeSuggestion();
    setSetting('gemini_last_generated', new Date().toISOString());
  } else {
    logger.info(`[Free] Auto-check: suggestion is fresh (${(ageMs / 3600000).toFixed(1)}h old) — no regen needed`);
  }
};

const runGeminiAutoCheck = async () => {
  logAutoCheckState();
  try {
    const key = getGeminiKey();
    if (!key) {
      logger.info('[Gemini] Auto-check: no API key configured — skipping');
      return;
    }

    // Skip everything when training is paused
    if (getSetting('training_paused') === '1') {
      logger.info('[Gemini] Auto-check: training paused — skipping auto-check');
      return;
    }

    // Free mode has no weekly plan to keep current — a completely different check.
    if (isFreeTrainingMode()) {
      await runFreeAutoCheck();
      return;
    }

    // Capture which dates were 'planned' BEFORE syncing, same as /api/activities/refresh,
    // so a newly-completed ride can be detected after the sync below.
    const preSyncPlan    = getStoredRecommendation()?.weeklyPlan || [];
    const prePlannedDates = new Set(
      // auto-skipped too: classifyCompletedEntries() can now complete those (a late-arriving ride).
      preSyncPlan.filter((e: any) => e.status === 'planned' || e.status === 'auto-skipped').map((e: any) => e.date)
    );

    // Sync activities first — auto-skip detection depends on having current ride data
    logger.info('[Gemini] Auto-check: syncing activities from Garmin before evaluation…');
    const synced = await syncActivitiesFromGarmin();

    // Detect auto-skips (planned days that passed with no activity) and newly-completed rides
    const stored = getStoredRecommendation();
    if (stored?.weeklyPlan) {
      // Don't auto-skip dates that fall within a completed pause period
      // paused_since is cleared on resume, so finished pauses come from the remembered windows.
      const pausedSince = getSetting('paused_since') || '';
      // Only after a sync that worked. "No ride on that day" means nothing when Garmin could not be
      // reached (an expired session, no network): marking those days missed told the coach the
      // athlete had stopped training, and it re-planned around a slump that may never have happened.
      const autoSkips = !synced ? [] : detectAutoSkippedEntries(stored.weeklyPlan)
        .filter(date => !pausedSince || date < localDate(new Date(pausedSince)))
        .filter(date => !isInPastPause(date));
      if (!synced) logger.info('[Gemini] Auto-check: Garmin sync did not succeed — not marking any day as auto-skipped this hour');

      const instantScoringEnabled = getSetting('instant_score_on_new_activity') !== '0';
      const newlyCompleted = prePlannedDates.size > 0
        ? stored.weeklyPlan.filter((e: any) => e.status === 'completed' && prePlannedDates.has(e.date))
        : [];
      const shouldRegenForNewActivity = instantScoringEnabled && newlyCompleted.length > 0;

      if (autoSkips.length > 0) {
        logger.info(`[Gemini] Auto-check: ${autoSkips.length} auto-skip(s) detected (${autoSkips.join(', ')}) — marking and regenerating`);
        autoSkips.forEach(date => updatePlanEntryStatus(date, 'auto-skipped'));
      }
      if (shouldRegenForNewActivity) {
        logger.info(`[Gemini] Auto-check: ${newlyCompleted.length} newly completed workout(s) (${newlyCompleted.map((e: any) => e.date).join(', ')}) — triggering instant AI re-evaluation`);
      }
      if (autoSkips.length > 0 || shouldRegenForNewActivity) {
        const updated = getStoredRecommendation();
        await generateRecommendation(updated?.weeklyPlan);
        setSetting('gemini_last_generated', new Date().toISOString());
        return; // already regenerated
      }
    }

    // Standard daily freshness check — only regenerate if a plan already exists.
    // The very first plan must be initiated by the user via the "Generate my first plan" button.
    const current = getStoredRecommendation();
    if (!current) {
      logger.info('[Gemini] Auto-check: no plan in DB — waiting for user to generate first plan');
      return;
    }

    // After the "no plan" check, for the same reason as in runFreeAutoCheck(). And only on fresh
    // ride data: with Garmin unreachable, "N days without a ride" is "N days we could not look",
    // and an expired session paused an athlete who may well have been riding.
    if (synced && maybeAutoPause()) return;

    const lastGenStr = getSetting('gemini_last_generated');
    const ageMs      = Date.now() - (lastGenStr && lastGenStr !== '0' ? new Date(lastGenStr).getTime() : 0);
    if (ageMs > 23 * 60 * 60 * 1000) {
      logger.info(`[Gemini] Auto-check: regenerating — plan is ${(ageMs / 3600000).toFixed(1)}h old (> 23h)`);
      await generateRecommendation(current.weeklyPlan);
      setSetting('gemini_last_generated', new Date().toISOString());
    } else {
      logger.info(`[Gemini] Auto-check: plan is fresh (${(ageMs / 3600000).toFixed(1)}h old) — no regen needed`);
    }
  } catch (err: any) {
    if (err.response?.status === 429) {
      // Stamp now so the 23h freshness check doesn't retry on next server restart
      setSetting('gemini_last_generated', new Date().toISOString());
      logger.warn(`[Gemini] Auto-check: 429 — ${geminiErrorMessage(err)} — backed off for 23h`);
    } else if (isGenerationCancelled(err)) {
      logger.info('[Gemini] Auto-check: stopped by the athlete — the next check tries again');
    } else {
      logger.warn(`[Gemini] Auto-check failed: ${geminiErrorMessage(err)}`);
    }
  }
};

runGeminiAutoCheck();
setInterval(runGeminiAutoCheck, 60 * 60 * 1000);

// ── Route planner ─────────────────────────────────────────────────────────────
// A separate view with its own router (route-planner.router.ts). Mounted before the SPA
// catch-all below, which would otherwise answer its GETs with index.html.
app.use(routePlannerRouter);

// ── Start ─────────────────────────────────────────────────────────────────────

// SPA catch-all: serve index.html for any non-API route (Vue Router history mode)
app.get('*', (_req: Request, res: Response) => {
  res.sendFile(path.join(frontendPath, 'index.html'));
});

app.listen(PORT, BIND_HOST, () => {
  const profile   = getStoredProfile();
  const acts      = getStoredActivities();
  const rec       = getStoredRecommendation();
  const geminiKey = getGeminiKey();
  const setup     = getSetting('setup_complete') === '1';
  const lastGen   = getSetting('gemini_last_generated');

  logger.info('='.repeat(60));
  logger.info(`${APP_NAME} backend started — listening on ${BIND_HOST}:${PORT}`);
  logger.info(`Profile: maxHR ${profile?.maxHr ?? '?'} bpm, LTHR ${profile?.lthr ?? '?'} bpm | Activities: ${acts.length} stored | Setup: ${setup ? 'yes' : 'no'}`);
  const freeMode  = isFreeTrainingMode();
  const freeSugg  = freeMode ? getCurrentFreeSuggestion() : null;
  const output    = freeMode
    ? `Free suggestion: ${freeSugg ? `${freeSugg.workoutType} [${freeSugg.status}]` : 'none'}`
    : `Plan: ${rec ? `${rec.workoutType} (${rec.loadAssessment?.fatigue} fatigue)` : 'none'}`;
  logger.info(`Gemini key: ${geminiKey ? maskKey(geminiKey) : 'not configured'} | Mode: ${freeMode ? 'free training' : 'weekly plan'} | Last generated: ${lastGen && lastGen !== '0' ? lastGen : 'never'} | ${output}`);
  logger.info('='.repeat(60));
  // Stored routes whose surface is not complete yet (no singletrack) are finished in the
  // background, a minute after startup so it stays out of the way of the first sync.
  setTimeout(() => { void backfillSurfaces(); }, 60_000);
});
