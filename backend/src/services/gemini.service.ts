import axios from 'axios';
import {
  getSetting,
  setSetting,
  upsertRecommendation,
  getStoredRecommendation,
  getStoredActivities,
  getStoredProfile,
  getStoredAnalysis,
  getCurrentFreeSuggestion,
  getFreeSuggestionHistory, rememberPlanScores, getPlanScoresByActivity,
  getRecentCheckins,
  getCheckinsSince,
  getUnscoredFreeSuggestions,
  insertFreeSuggestion,
  setFreeSuggestionScore,
  PlanEntry,
  PlanChange,
  FreeSuggestion,
  routesOfRides,
  AiFallback,
  AiFailure,
  AiFailReason,
  GarminStale,
} from './database.service';
import { localDate, localDateTime, normalizeStartTime, toRpe, toFeeling, USER_TZ, APP_NAME } from '../utils';
import { sanitizeStructure, normalizeWorkoutType } from './workout.service';
import { getFtp, getBest20MinPower, hasRecentPowerRides, intensityFactor, FTP_FROM_20MIN } from './power.service';
import { getAge } from './age.service';
import logger from '../logger';
import { loadPrompt, renderPrompt } from '../prompts/loader';
import { parseZones, hrGapMinutes } from './ride-metrics';
import { parseGoalEvent, goalStatus, goalEventBlock, GoalStatus } from './goal-event';
import { planRuleViolations, RuleDay } from './plan-rules';
import { buildCoachViewContext, storeCoachView, coachViewOffBlock, NO_COACH_VIEW_BLOCK, CoachViewContext } from './review.service';

// ── Key helpers ───────────────────────────────────────────────────────────────

/** Forward-looking plan length in days — kept wide enough that a lagged regen still covers "next week" with real data. */
const PLAN_WINDOW_DAYS = 14;

/**
 * How many leading days of the plan get a full step-by-step workout structure.
 *
 * Only this window is ever pushed to Garmin (syncAndScheduleWorkouts covers today..today+6),
 * and the plan regenerates daily — so a second-week day is always re-planned, with a fresh
 * structure, before it can be ridden. Generating its steps now produces output the app
 * throws away, and it is exactly that waste that drives the response into MAX_TOKENS
 * truncation. Asking for structures on the first week only roughly halves the output
 * without losing anything the athlete can act on.
 */
const STRUCTURED_WINDOW_DAYS = 7;

export const getGeminiKey = (): string | null => getSetting('gemini_api_key') || null;

export const maskKey = (key: string): string =>
  key.length > 6 ? key.slice(0, 6) + '***' : '***';

// ── Model ID ──────────────────────────────────────────────────────────────────
// The model is user-supplied (the settings form allows a free-text ID so brand-new or
// paid-tier models can be used without an app update) and gets interpolated straight into
// the request path: /v1beta/models/{model}:generateContent. It therefore has to be
// validated, not just non-empty — a value containing '/', '?' or '..' would rewrite the
// endpoint rather than name a model.

/**
 * Fallback model — what the app uses when nothing has been chosen yet. Gemini 4 Hydrogen
 * (Nov 2026) is Google's successor to 3.8 Flash: the Flash tier of Gemini 4 under another name.
 */
export const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';

/**
 * Tidy a user-entered model ID: trim, drop the 'models/' prefix Google's own docs and
 * ListModels responses show (people paste it verbatim), and lowercase it.
 */
export const normalizeModelId = (raw: string): string =>
  raw.trim().replace(/^models\//i, '').toLowerCase();

/**
 * Lowercase alphanumeric segments joined by dots or hyphens — the shape every Gemini and
 * Gemma model ID takes (gemini-3.8-flash, gemini-2.5-flash-lite, gemini-3.1-pro-preview,
 * gemma-3-27b-it). Deliberately not a hardcoded allowlist: the whole point is that a model
 * released after this build can still be entered.
 */
export const isValidModelId = (id: string): boolean =>
  /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(id);

/** The model to call, falling back to the default if the stored value is missing/unusable. */
export const getGeminiModel = (): string => {
  const stored = normalizeModelId(getSetting('gemini_model') || '');
  return stored && isValidModelId(stored) ? stored : DEFAULT_GEMINI_MODEL;
};

/** The two presets the settings form offers ("Accurate" and "Super fast"). */
export const ACCURATE_MODEL = DEFAULT_GEMINI_MODEL;
export const FAST_MODEL     = 'gemini-3.5-flash-lite';

/**
 * Automatic model fallback, setting 'gemini_model_fallback'. Opt-out: on unless it is '0'.
 *
 * Google's models fail in ways that have nothing to do with the request: a new model is
 * overloaded (503) for days, a free-tier key runs out of its daily quota for ONE model (429)
 * while the others still answer, and under load a call can sit for five minutes before it
 * answers at all. The server logs show 3.8-flash (then Accurate) taking 100-350s on most days while
 * flash-lite answered the identical prompt in 2-5s. Without a fallback each of those is a
 * plan that does not update, or an athlete watching "being updated" for minutes.
 */
export const isModelFallbackEnabled = (): boolean => getSetting('gemini_model_fallback') !== '0';

/**
 * The models to try, in order. Always ends at Super fast, never goes back up: a custom model
 * falls back to Accurate and then Super fast, Accurate to Super fast, Super fast to nothing.
 */
export const getModelChain = (): string[] => {
  const selected = getGeminiModel();
  if (!isModelFallbackEnabled() || selected === FAST_MODEL) return [selected];
  if (selected === ACCURATE_MODEL) return [ACCURATE_MODEL, FAST_MODEL];
  return [selected, ACCURATE_MODEL, FAST_MODEL];
};

/**
 * What a result records when a fallback model answered instead of the one the athlete chose;
 * null when the chosen model answered. Stored with the plan, the free suggestion and a route, so
 * the UI can say beside that result which model wrote it and what happened to the others.
 */
export const aiFallbackOf = (used: string | null | undefined, failed: AiFailure[] = []): AiFallback | null => {
  const wanted = getGeminiModel();
  return used && used !== wanted ? { used, wanted, failed: uniqueFailures(failed) } : null;
};

/** The same model failing the same way twice (a retry) is said once. */
export const uniqueFailures = (failed: AiFailure[]): AiFailure[] =>
  failed.filter((f, i) => failed.findIndex(g => g.model === f.model && g.reason === f.reason) === i);

/** Why a call to a model failed, in the few kinds the athlete is told about. */
export const aiFailReason = (err: any): AiFailReason => {
  if (err?.aiReason) return err.aiReason;
  const status = err?.response?.status;
  if (status === 429) return 'quota';
  if (status >= 500) return 'busy';
  if (err?.code === 'ECONNABORTED' || /timeout/i.test(String(err?.message ?? ''))) return 'timeout';
  return status ? 'refused' : 'unreachable';
};

/**
 * The failed attempts of one model chain, kept beside the chain array itself: a plan generation
 * passes its chain through several calls (the MAX_TOKENS window retries), and a model dropped in
 * the first is the reason a fallback answered the last.
 */
const chainFailures = new WeakMap<string[], AiFailure[]>();
export const failuresOf = (models: string[]): AiFailure[] => {
  let list = chainFailures.get(models);
  if (!list) chainFailures.set(models, (list = []));
  return list;
};

/** An error that says which attempts failed and why, for a caller that records it. */
const withFailures = (err: any, failures: AiFailure[]): any => {
  if (err && typeof err === 'object') err.aiFailures = uniqueFailures(failures);
  return err;
};

/**
 * Thinking settings for a model, or undefined to leave the API default alone.
 *
 * Gemini 3+ thinks dynamically at a high level unless told otherwise, and on this prompt
 * that was 20-30s of hidden reasoning per plan (flash-lite answered the same prompt in
 * 2-5s). Thinking tokens also count against maxOutputTokens, so a long think could
 * trigger a MAX_TOKENS retry and double the wait. 'low' is accepted by every Gemini 3
 * tier, Pro included, and by Gemini 4 Hydrogen, whose default is 'high' (it has no
 * 'minimal'; 'low' is its least). Lite models already default to minimal thinking — forcing 'low'
 * would make them slower — and older families (2.x: thinkingBudget, Gemma: none) reject
 * thinkingLevel outright, so both are left untouched. The model is free text, hence a
 * pattern rather than a list.
 */
const thinkingConfigFor = (model: string): { thinkingLevel: string } | undefined => {
  const major = parseInt(model.match(/^gemini-(\d+)/)?.[1] ?? '0', 10);
  if (major < 3 || model.includes('lite')) return undefined;
  return { thinkingLevel: 'low' };
};

/**
 * Statuses worth retrying: 429 is a rate limit, 500/503/504 are Google-side and transient —
 * 503 ("model overloaded") is routine for a freshly released model and usually clears
 * within seconds. Anything else (400 bad request, 403 bad key, 404 unknown model) will
 * fail the same way every time, so it is thrown straight away.
 */
const RETRYABLE_STATUSES = new Set([429, 500, 503, 504]);
const MAX_GEMINI_ATTEMPTS = 4;
/**
 * Per attempt. Generous on purpose: under heavy load a real gemini-3.8-flash plan call took
 * 322s to answer (measured), so this only exists to stop a call that never answers at all.
 * Not retried — a request that hung this long is not one to repeat three times.
 */
const GEMINI_TIMEOUT_MS = 420_000;

/**
 * Thrown when the athlete stops a plan or free generation (cancelGeneration()). Nothing is
 * written: the plan or suggestion on screen stays, and no fallback model is tried.
 */
export class GenerationCancelledError extends Error {
  constructor() { super('Generation cancelled'); this.name = 'GenerationCancelledError'; }
}
export const isGenerationCancelled = (err: unknown): boolean => err instanceof GenerationCancelledError;

/** A wait between retries that ends at once, with GenerationCancelledError, when the signal aborts. */
const waitUnlessCancelled = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new GenerationCancelledError());
    const onAbort = () => { clearTimeout(timer); reject(new GenerationCancelledError()); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/**
 * POST a generateContent request, retrying transient failures. A 429 honours Retry-After
 * (quota exhaustion sends a long one); a 5xx backs off 3s, 6s, 12s, because an overloaded
 * model needs longer to recover than a rate window does.
 */
const callGemini = async (label: string, model: string, key: string, body: object, deadline?: number, signal?: AbortSignal): Promise<any> => {
  const startedAt = Date.now();
  for (let attempt = 1; ; attempt++) {
    try {
      // A timeout is not optional. Under load Google can hold the connection open without
      // answering; with axios' default (none) the call never settled, the single-flight
      // guard never released, and every later generation joined the hung one — the UI sat on
      // "Your plan is being updated…" until the app was restarted. Real calls take 5-80s, 5+ min under load.
      const response = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
        body,
        // With a deadline (a fallback model is waiting) an attempt gets only what is left of it.
        { timeout: deadline ? Math.max(1_000, Math.min(GEMINI_TIMEOUT_MS, deadline - Date.now())) : GEMINI_TIMEOUT_MS, signal }
      );
      logUsage(label, startedAt, response);
      return response;
    } catch (err: any) {
      if (signal?.aborted) throw new GenerationCancelledError();
      const status = err.response?.status;
      const reason = err.response?.data?.error?.message ?? err.message;
      if (!RETRYABLE_STATUSES.has(status) || attempt >= MAX_GEMINI_ATTEMPTS) {
        logger.warn(`[Gemini] ${label} failed (${status ?? 'no response'}) after ${attempt} attempt(s): ${reason}`);
        throw err;
      }
      const retryAfterSec = parseInt(err.response.headers?.['retry-after'] ?? '0', 10);
      const waitMs = status === 429 && retryAfterSec > 0
        ? retryAfterSec * 1000
        : (status === 429 ? 2000 : 3000) * 2 ** (attempt - 1);
      // A retry that cannot finish before the deadline is pointless: the next model is ready
      // now. This is also what makes a 429 with a long Retry-After fall back immediately.
      if (deadline && Date.now() + waitMs >= deadline) {
        logger.warn(`[Gemini] ${label}: ${status} (${reason}) — no time left to retry ${model}`);
        throw err;
      }
      logger.warn(`[Gemini] ${label}: ${status} (${reason}) — retry ${attempt}/${MAX_GEMINI_ATTEMPTS - 1} in ${waitMs}ms`);
      await waitUnlessCancelled(waitMs, signal);
    }
  }
};

/** Duration + token split per call, so a slow generation shows where the time went. */
const logUsage = (label: string, startedAt: number, response: any): void => {
  const u = response?.data?.usageMetadata ?? {};
  logger.info(
    `[Gemini] ${label} took ${((Date.now() - startedAt) / 1000).toFixed(1)}s | ` +
    `prompt: ${u.promptTokenCount ?? '?'} (cached: ${u.cachedContentTokenCount ?? 0}) | ` +
    `thoughts: ${u.thoughtsTokenCount ?? 0} | output: ${u.candidatesTokenCount ?? '?'} tokens`
  );
};

/**
 * How long one model may take, retries included, before the next model in the chain takes
 * over. Only applies when there IS a next model; the last one keeps the full per-attempt
 * GEMINI_TIMEOUT_MS. 90s covers a normal 3.8-flash plan (5-80s) and cuts off the multi-minute
 * waits seen under load, where flash-lite answers the same prompt in seconds.
 */
const FALLBACK_AFTER_MS = 90_000;

/**
 * callGemini() across the model chain: on any failure (error status after retries, timeout,
 * no answer within FALLBACK_AFTER_MS) the next model gets the same request. The body is built
 * per model because thinkingConfig depends on it.
 *
 * `models` is shortened in place to start at the model that answered, so a later call in the
 * same generation (the MAX_TOKENS window retries) does not wait on a model that just failed.
 */
const callGeminiWithFallback = async (
  label: string,
  models: string[],
  key: string,
  buildBody: (model: string) => object,
  recordModel = true,
  fallbackAfterMs = FALLBACK_AFTER_MS,
  signal?: AbortSignal
): Promise<{ response: any; model: string }> => {
  while (models.length > 0) {
    const [model, next] = models;
    try {
      const response = await callGemini(label, model, key, buildBody(model), next ? Date.now() + fallbackAfterMs : undefined, signal);
      // The header shows when the last plan came from a fallback model rather than the chosen one.
      // Calls that are not a plan or suggestion (the route planner) leave that record alone.
      if (recordModel) setSetting('gemini_last_model', model);
      return { response, model };
    } catch (err: any) {
      // Stopped by the athlete: not a model failure, and no reason to ask the next model.
      if (isGenerationCancelled(err)) throw err;
      failuresOf(models).push({ model, reason: aiFailReason(err) });
      if (!next) throw withFailures(err, failuresOf(models));
      const status = err.response?.status;
      const reason = err.response?.data?.error?.message ?? (err.code === 'ECONNABORTED' ? 'no answer in time' : err.message);
      logger.warn(`[Gemini] ${label}: ${model} failed (${status ?? 'no response'}: ${reason}) — falling back to ${next}`);
      models.shift();
    }
  }
  throw new Error('No model to call');
};

/**
 * JSON.parse that forgives the wrappers a small model adds around its answer: a code fence, a
 * sentence before or after the object. Anything else still throws.
 */
const parseLooseJson = (raw: string): any => {
  try { return JSON.parse(raw); } catch { /* try without the wrapping */ }
  const unfenced = raw.replace(/```(?:json)?/gi, '');
  const from = unfenced.indexOf('{');
  const to = unfenced.lastIndexOf('}');
  if (from < 0 || to <= from) throw new Error('not JSON');
  return JSON.parse(unfenced.slice(from, to + 1));
};

/**
 * One JSON answer from the AI for a caller outside the training plan (the route planner).
 * Same key, model chain, retries and fallback as a plan generation, so a route request behaves
 * like the rest of the app; it does not touch gemini_last_model, which describes the plan.
 * Throws when there is no key, the answer is empty, cut off or not JSON.
 */
/** Extra output tokens for a thinking model's reasoning in generateJson(); a ceiling, not a cost. */
const JSON_THINKING_HEADROOM = 8192;

export const generateJson = async (
  label: string,
  systemInstruction: string,
  prompt: string,
  opts: {
    temperature?: number; maxOutputTokens?: number; quickMs?: number; stepMs?: number; repair?: (raw: string) => string;
    /** The model that answered, and the attempts that failed before it. A thrown error carries `aiFailures`. */
    onModel?: (model: string, failed: AiFailure[]) => void;
    /** Stops the call (and a retry wait) at once with GenerationCancelledError. */
    signal?: AbortSignal;
  } = {}
): Promise<any> => {
  const key = getGeminiKey();
  if (!key) throw new Error('AI API key not configured.');

  // maxOutputTokens is the caller's budget for the answer. Thinking tokens count against the
  // same limit, so a thinking model gets JSON_THINKING_HEADROOM on top: Hydrogen at 'low'
  // thought 3855 tokens on a route selection and cut a 4096 budget off mid-answer (Dec 2026).
  const buildBody = (m: string) => {
    const thinkingConfig = thinkingConfigFor(m);
    return {
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: opts.temperature ?? 0.2,
        maxOutputTokens: (opts.maxOutputTokens ?? 8192) + (thinkingConfig ? JSON_THINKING_HEADROOM : 0),
        thinkingConfig
      }
    };
  };

  // quickMs: a small job the caller can do without (it has its own fallback). It goes straight
  // to the last model of the chain, the fastest one the athlete's settings allow, and gets
  // that long in total instead of the minutes a plan may take.
  // stepMs: the whole chain, but each model that has a successor gets only this long. For a
  // call someone is watching: the plan's 90s per model added up to a wait of three minutes.
  let response: any;
  let model: string;
  const chain = getModelChain();
  const failures = failuresOf(chain);
  if (opts.quickMs) {
    model = chain.slice(-1)[0];
    try {
      response = await callGemini(label, model, key, buildBody(model), Date.now() + opts.quickMs, opts.signal);
    } catch (err: any) {
      if (isGenerationCancelled(err)) throw err;
      failures.push({ model, reason: aiFailReason(err) });
      throw withFailures(err, failures);
    }
  } else {
    ({ response, model } = await callGeminiWithFallback(label, chain, key, buildBody, false, opts.stepMs, opts.signal));
  }
  /** An answer that cannot be used: this model is the one that failed, for that reason. */
  const unusable = (message: string, reason: AiFailReason) => {
    const err: any = new Error(message);
    err.aiReason = reason;
    return withFailures(err, [...failures, { model, reason }]);
  };

  const candidate = response.data?.candidates?.[0];
  const rawText: string = (candidate?.content?.parts || []).map((p: any) => p.text ?? '').join('');
  const finishReason = candidate?.finishReason ?? 'unknown';
  logger.info(`[Gemini] ${label}: answered by ${model} | finishReason: ${finishReason} | ${rawText.length} chars`);
  opts.onModel?.(model, uniqueFailures(failures));
  if (finishReason === 'MAX_TOKENS') throw unusable('The AI answer was cut off.', 'cut-off');
  if (!rawText) throw unusable('Empty response from the AI.', 'empty');
  try {
    return parseLooseJson(rawText);
  } catch {
    // A caller that knows how its answers go wrong gets one go at mending this one.
    if (opts.repair) {
      try { return parseLooseJson(opts.repair(rawText)); } catch { /* reported below */ }
    }
    // The text is logged because "invalid JSON" alone says nothing about what to fix.
    logger.warn(`[Gemini] ${label}: answer is not JSON: ${rawText.slice(0, 800)}`);
    throw unusable(`The AI returned invalid JSON (${rawText.length} chars).`, 'unreadable');
  }
};

// ── Zone helpers ──────────────────────────────────────────────────────────────

/** Guard against short/malformed zone arrays from a stored activity row. */
// parseZones() and hrGapMinutes() live in ride-metrics.ts (the Coach's view needs them too);
// re-exported here for the callers that always imported them from this module.
export { parseZones, hrGapMinutes };

/** Format zone seconds array as a readable string for the prompt, e.g. "z1=8m z2=32m z3=6m z4=14m z5=3m" */
const fmtZones = (zones: number[]): string =>
  zones.map((s, i) => `z${i + 1}=${Math.round(s / 60)}m`).join(' ');

/**
 * One line per ride instead of JSON.stringify(..., null, 2).
 * Pretty-printed JSON spent a large share of the prompt on braces and indentation that carry
 * no meaning for the model, and a flat table is easier to scan across 21 rows than nested
 * objects. Keep the column order in sync with ACTIVITY_DATA_NOTES, which tells the model how
 * to read it.
 */
/** Power figures of a stored ride, in the prompt's shape, or null when it has none. */
const ridePower = (a: any, ftp: number | null) =>
  (a.averagePower ?? 0) > 0
    ? {
        avg:    a.averagePower,
        np:     a.normPower ?? null,
        if:     intensityFactor(a.normPower, ftp),
        // Left out of rides too short to contain a real 20-minute effort.
        best20: (a.durationMinutes ?? 0) >= 20 ? (a.max20MinPower ?? null) : null,
        max:    a.maxPower || null,
      }
    : null;

/**
 * One completed ride as evidence for its execution score, shared by the plan's compliance
 * block and free mode's suggestion history. Heart rate and power each appear only when the
 * ride has them, so a ride without a strap never reads as "avg 0 bpm".
 */
const describeRideForScoring = (act: any): string => {
  const parts = [`${act.durationMinutes} min`];
  parts.push((act.averageHr ?? 0) > 0 ? `avg ${act.averageHr} bpm` : 'no heart rate data');
  const zones = parseZones(act.timeInZones);
  if (zones) parts.push(`zones: ${fmtZones(zones)}`);
  const gap = hrGapMinutes(act);
  if (gap > 0) parts.push(`heart rate dropped out for ${gap} of ${act.durationMinutes} min (zones cover only the rest)`);
  const power = ridePower(act, getFtp().ftp);
  if (power) parts.push(`power: ${formatPower(power)}`);
  if (act.perceivedExertion != null)    parts.push(`rpe=${toRpe(act.perceivedExertion)}`);
  if (act.feelingAfterExercise != null) parts.push(`feeling=${toFeeling(act.feelingAfterExercise)}`);
  return parts.join(', ');
};

const formatPower = (p: any): string => {
  if (!p) return 'power=n/a';
  return [
    `avg=${p.avg}W`,
    p.np     ? `np=${p.np}W`         : null,
    p.if     ? `if=${p.if.toFixed(2)}` : null,
    p.best20 ? `best20=${p.best20}W` : null,
    p.max    ? `max=${p.max}W`       : null,
  ].filter(Boolean).join(' ');
};

export const formatActivityLines = (acts: any[]): string => {
  if (acts.length === 0) return '(no rides recorded in this window)';
  return acts.map(a => {
    const zones = a.zonesMin
      ? `z1=${a.zonesMin.z1} z2=${a.zonesMin.z2} z3=${a.zonesMin.z3} z4=${a.zonesMin.z4} z5=${a.zonesMin.z5}${a.hrGapMin ? ` hr-dropout=${a.hrGapMin}` : ''}`
      : 'zones=n/a';
    const feedback = [
      a.rpe     != null ? `rpe=${a.rpe}`         : null,
      a.feeling != null ? `feeling=${a.feeling}` : null
    ].filter(Boolean).join(' ') || 'unrated';
    // Quotes stripped: the name is the athlete's or the AI's, and the line quotes it.
    const route = a.route
      ? ` | route="${String(a.route.name).replace(/["\n]/g, ' ').slice(0, 60)}"${a.route.unpaved != null ? ` unpaved=${a.route.unpaved}%` : ''}`
      : '';
    return `${a.date} | ${a.durationMin}min | ${a.avgHr > 0 ? `${a.avgHr}bpm` : 'hr=n/a'} | ${a.distKm}km | ${zones} | ${formatPower(a.power)} | ${feedback}${route}`;
  }).join('\n');
};

/**
 * Pre-computed training load.
 *
 * The model was being asked to derive all of this from the ride list on every call: summing
 * zone minutes across three weeks, and date arithmetic to work out how long ago the last hard
 * effort was. Both are things language models get wrong silently, and the answers drive every
 * decision downstream. Computing them here costs ~50 tokens and makes them exact.
 */
/** Whole-ride intensity factor that counts as a hard effort when a ride has no HR zones.
 *  Roughly where a Threshold session lands with its warm-up and recoveries included. */
const HARD_RIDE_IF = 0.85;

/**
 * Weekly ride figures over the last four 7-day blocks: what TRAINING LOAD states and what the
 * FREQUENCY check in code (plan-rules.ts) holds the plan to. One function, so both always use
 * the same number. `acts` newest first, with a startTime.
 */
const rideFrequency = (acts: any[], today: string) => {
  const dayOffset = (n: number): string => {
    const d = new Date(today + 'T12:00:00');
    d.setDate(d.getDate() + n);
    return localDate(d);
  };
  const dateOf = (a: any): string => a.startTime.slice(0, 10);
  const windowStats = (fromOffset: number, toOffset: number) => {
    const from = dayOffset(fromOffset);
    const to   = dayOffset(toOffset);
    const inWindow = acts.filter(a => dateOf(a) >= from && dateOf(a) <= to);
    return {
      rides:   inWindow.length,
      minutes: inWindow.reduce((s, a) => s + (a.durationMinutes || 0), 0),
      z3plus:  Math.round(inWindow.reduce((s, a) => {
        const z = parseZones(a.timeInZones);
        return s + (z ? (z[2] + z[3] + z[4]) / 60 : 0);
      }, 0))
    };
  };

  const weeks = [windowStats(-6, 0), windowStats(-13, -7), windowStats(-20, -14), windowStats(-27, -21)];

  // Average only across the 7-day blocks the stored history actually reaches. Averaging a
  // real week against three empty ones would report a fraction of the athlete's true load
  // as if it were fact, and the model has no way to tell the difference.
  const oldestRide  = acts.length ? dateOf(acts[acts.length - 1]) : null;
  const historyDays = oldestRide
    ? Math.round((new Date(today + 'T12:00:00').getTime() - new Date(oldestRide + 'T12:00:00').getTime()) / 86_400_000)
    : 0;
  const blocksCovered = Math.max(1, Math.min(weeks.length, Math.ceil((historyDays + 1) / 7)));
  // Divided by the weeks the history really spans, not by whole blocks: an oldest ride on day
  // 21 starts a fourth block holding one day, and dividing by 4 read 9 rides in 22 days (2.9 a
  // week) as 2.25, which the plan then followed as "2 rides a week". At least one week, so two
  // days of history do not read as a week's worth times three.
  const weeksCovered = Math.max(1, Math.min(weeks.length * 7, historyDays + 1) / 7);

  // Rides per week over the same covered blocks — the FREQUENCY rule in the plan prompt is
  // keyed on this number, so it has to be stated rather than left for the model to count.
  const avgRidesPerWeek = Math.round(
    (weeks.slice(0, blocksCovered).reduce((s, w) => s + w.rides, 0) / weeksCovered) * 10
  ) / 10;
  const ridesToPlan = Math.max(1, Math.round(avgRidesPerWeek));

  return { weeks, historyDays, blocksCovered, weeksCovered, avgRidesPerWeek, ridesToPlan };
};

/** `freeMode`: no weekly plan there, so no RIDES PER WEEK line (the FREQUENCY rule is plan-only). */
const buildTrainingLoadBlock = (freeMode = false): string => {
  const today = localDate();
  const dayOffset = (n: number): string => {
    const d = new Date(today + 'T12:00:00');
    d.setDate(d.getDate() + n);
    return localDate(d);
  };

  const acts   = getStoredActivities().filter(a => a.startTime);   // newest first
  const dateOf = (a: any): string => a.startTime.slice(0, 10);
  const fmt    = (min: number): string => `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}`;

  const { weeks, historyDays, blocksCovered, weeksCovered, avgRidesPerWeek, ridesToPlan } = rideFrequency(acts, today);
  const avgPerWeek = Math.round(
    weeks.slice(0, blocksCovered).reduce((s, w) => s + w.minutes, 0) / weeksCovered
  );

  // "Hard" = at least 10 minutes above threshold, which is what actually needs recovering
  // from — a ride that merely touched Z4 for a minute on a climb does not count.
  // A ride without heart rate zones but with power counts by intensity factor instead: without
  // that, a hard ride with a forgotten strap reads as no hard effort at all and the model
  // stacks another quality session on top of it.
  const { ftp } = getFtp();
  const hardByPower = (a: any): boolean => {
    const iF = intensityFactor(a.normPower, ftp);
    return iF != null && iF >= HARD_RIDE_IF && (a.durationMinutes ?? 0) >= 20;
  };
  // A ride whose strap dropped out is judged by both: its zones only cover part of it.
  const lastHard = acts.find(a => {
    const z = parseZones(a.timeInZones);
    if (!z) return hardByPower(a);
    return (z[3] + z[4]) / 60 >= 10 || (hrGapMinutes(a) > 0 && hardByPower(a));
  });
  const dropouts = acts.filter(a => hrGapMinutes(a) > 0);
  // Rides the zone figures cannot see, but power can.
  const powerOnly = acts.filter(a => !parseZones(a.timeInZones) && (a.averagePower ?? 0) > 0);
  const daysSinceHard = lastHard
    ? Math.round((new Date(today + 'T12:00:00').getTime() - new Date(dateOf(lastHard) + 'T12:00:00').getTime()) / 86_400_000)
    : null;

  const rideDates = new Set(acts.map(dateOf));
  const lastRide  = acts[0] ? dateOf(acts[0]) : null;
  let streak = 0;
  if (lastRide) {
    const cursor = new Date(lastRide + 'T12:00:00');
    while (rideDates.has(localDate(cursor))) {
      streak++;
      cursor.setDate(cursor.getDate() - 1);
    }
  }

  // Start at yesterday: today is not over, so its lack of a ride proves nothing.
  let lastRestDay: string | null = null;
  for (let i = -1; i >= -28; i--) {
    const d = dayOffset(i);
    if (!rideDates.has(d)) { lastRestDay = d; break; }
  }


  const withZones = acts.filter(a => parseZones(a.timeInZones)).length;

  // The two numbers the volume rules key on, stated rather than left to the model (rule 20):
  // how many rides a week to plan (FREQUENCY), and how long the week's long ride is when READY
  // (1.25 × the average ride of TRAINING ANALYSIS, the same yardstick the test evaluator uses).
  const avgRideMin = Number(getStoredAnalysis()?.averageRideDurationMinutes) || 0;
  const longRideMin = avgRideMin > 0 ? Math.max(45, Math.round((avgRideMin * 1.25) / 5) * 5) : null;

  return `TRAINING LOAD (pre-computed from the full ride history — use these figures, do not re-derive them):
- Last 7 days: ${weeks[0].rides} ride(s), ${fmt(weeks[0].minutes)} total, ${weeks[0].z3plus} min in Z3+
- Preceding 7-day blocks (most recent first): ${weeks.slice(1).map(w => `${fmt(w.minutes)} (${w.rides} rides)`).join(', ')}
- ${blocksCovered}-week average: ${fmt(avgPerWeek)} and ${avgRidesPerWeek} rides per week${blocksCovered < weeks.length ? ` (only ${historyDays} days of ride history are stored — do not read this as a long-term baseline)` : ''}${freeMode ? '' : `
- RIDES PER WEEK to plan (FREQUENCY): ${ridesToPlan}`}${longRideMin ? `
- LONG RIDE when READY: at least ${fmt(longRideMin)} (1.25 × the average ride of ${avgRideMin} min)` : ''}
- Days since last hard effort (>=10 min in Z4/Z5${powerOnly.length > 0 && ftp ? `, or if >= ${HARD_RIDE_IF} on a ride without HR zones` : ''}): ${daysSinceHard ?? 'no such effort in stored history'}
- Consecutive training days: ${streak}${lastRide ? ` (most recent ride ${lastRide})` : ''}
- Most recent day without a ride: ${lastRestDay ?? 'none in the last 28 days'}
- Zone data present for ${withZones} of ${acts.length} stored rides${withZones < acts.length ? ' — the Z3+ and Z4/Z5 figures above count only those' : ''}${powerOnly.length > 0 ? `
- ${powerOnly.length} stored ride(s) have power but no heart rate zones (most recent ${dateOf(powerOnly[0])}): judge their intensity from their power figures in RECENT ACTIVITIES, not from the zone totals above` : ''}${dropouts.length > 0 ? `
- ${dropouts.length} stored ride(s) lost heart rate for part of the ride (most recent ${dateOf(dropouts[0])}, ${hrGapMinutes(dropouts[0])} of ${dropouts[0].durationMinutes} min missing): the zone totals above undercount them; judge them by duration, power where present, and rpe/feeling` : ''}

`;
};

/**
 * How far back check-in history is shown to the model.
 *
 * A window in DAYS, not a row count. Checking in is optional and many athletes will do it
 * sporadically, so "the last 10 rows" could reach back months and present a bad day from
 * five weeks ago directly under a heading the model is told to weigh above everything else.
 */
const CHECKIN_HISTORY_DAYS = 14;

const FEELING_WORDS: Record<number, string> = {
  1: 'exhausted', 2: 'tired', 3: 'normal', 4: 'good', 5: 'strong'
};

/**
 * The athlete's own reports, newest first, with today marked.
 * Empty string when they have never checked in — an empty header would read as evidence
 * of nothing being wrong, which is exactly the inference CHECKIN_NOTES forbids.
 */
const buildCheckinBlock = (): string => {
  const today  = localDate();
  const cutoff = new Date(today + 'T12:00:00');
  cutoff.setDate(cutoff.getDate() - CHECKIN_HISTORY_DAYS);
  const cutoffStr = localDate(cutoff);

  // Fetch generously, then bound by date — anything older is history, not current state.
  const checkins = getRecentCheckins(CHECKIN_HISTORY_DAYS + 1).filter(c => c.date >= cutoffStr);   // today and the 14 days before
  if (checkins.length === 0) return '';
  const lines = checkins.map(c => {
    const dow  = new Date(c.date + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short' });
    const when = c.date === today ? `TODAY (${c.date})` : `${c.date} (${dow})`;
    return `- ${when}: ${c.feeling}/5 ${FEELING_WORDS[c.feeling] ?? ''}${c.note ? ` — "${c.note}"` : ''}`;
  });

  return `DAILY CHECK-INS (self-reported, independent of any ride):\n${lines.join('\n')}\n\n`;
};

/**
 * Which future days changed workout type in this regeneration.
 *
 * Computed here rather than taken from the model, because a plan that rearranges itself
 * daily is only trustworthy if the list of what moved is exact. The model is asked for the
 * reason (changeNote) and never for the facts.
 *
 * Only forward, still-planned days count: a day that has passed cannot be acted on, and a
 * status flip (planned -> completed) is something the athlete did, not a change of plan.
 */
const diffPlans = (previous: PlanEntry[], next: PlanEntry[]): PlanChange[] => {
  const today      = localDate();
  const prevByDate = new Map(previous.map(e => [e.date, e]));

  return next.reduce<PlanChange[]>((changes, entry) => {
    if (entry.date < today) return changes;
    const was = prevByDate.get(entry.date);
    if (!was || was.status !== 'planned' || was.type === entry.type) return changes;
    changes.push({ date: entry.date, from: was.type, to: entry.type });
    return changes;
  }, []);
};

/**
 * The load assessment from the plan being revised.
 *
 * PLAN STABILITY condition (d) — "the athlete's fatigue assessment has changed from the
 * previous plan" — was unevaluable without this: the previous assessment was never in the
 * prompt, so the model could only guess at whether it had changed.
 */
const buildPreviousAssessmentBlock = (): string => {
  const prev = getStoredRecommendation()?.loadAssessment;
  if (!prev || typeof prev !== 'object') return '';
  return `PREVIOUS ASSESSMENT (your own, from the plan you are now revising):
- Fatigue: ${prev.fatigue ?? 'unknown'} | Load trend: ${prev.weeklyLoadTrend ?? 'unknown'}${prev.insight ? `
- "${prev.insight}"` : ''}
PLAN STABILITY condition (d) depends on whether your new assessment differs from this one.

`;
};


// ── Completion / skip detection ───────────────────────────────────────────────

/**
 * Returns true when an activity name looks like a Velomate structured workout.
 * Garmin prefixes the location when recording a scheduled workout, e.g.
 * "Tilburg - Velomate Long Ride" → contains "velomate".
 */
const isAppActivity = (name: string): boolean =>
  (name || '').toLowerCase().includes(APP_NAME.toLowerCase());

/**
 * Binary activity match: marks any planned entry as 'completed' if a Garmin activity
 * exists on that date. Quality scoring is delegated entirely to the AI in
 * generateRecommendation() — executionScore (0-100) and executionNote come back in the
 * same Gemini call that regenerates the weekly plan.
 *
 * Activity selection per date (priority order):
 *   1. Activity whose name contains "Velomate" (Garmin appended workout name on record)
 *   2. Longest activity on that date (fallback)
 *
 * Including today (<=) means a same-day sync immediately marks the workout as done.
 */
/**
 * The ride that answers each date: a Velomate-named activity wins, else the longest ride.
 * Shared by completion matching and the compliance block, so the ride the AI is shown for
 * scoring is always the ride that completed the entry (they used different rules once, and a
 * long commute got scored against the Threshold session ridden the same day).
 */
export const bestRidePerDate = (activities: any[]): Map<string, any> => {
  const actMap = new Map<string, any>();
  activities
    .filter(a => a.startTime)
    .forEach(a => {
      const date     = a.startTime.slice(0, 10);
      const existing = actMap.get(date);
      const aIsUB    = isAppActivity(a.name);
      const exIsUB   = existing ? isAppActivity(existing.name) : false;

      if (!existing) {
        actMap.set(date, a);
      } else if (aIsUB && !exIsUB) {
        actMap.set(date, a);
      } else if (aIsUB === exIsUB && a.durationMinutes > existing.durationMinutes) {
        actMap.set(date, a);
      }
    });
  return actMap;
};

export const classifyCompletedEntries = (
  plan: PlanEntry[]
): Array<{ date: string; status: 'completed' }> => {
  const actMap = bestRidePerDate(getStoredActivities());

  const today = localDate();

  // Rest is deliberately excluded: riding on a planned rest day does not "complete" it, and
  // marking it so hands the AI a Rest entry flagged NEEDS SCORING — a case the rubric has no
  // band for, producing a meaningless score that then feeds straight back into planning.
  // The ride itself is already visible to the model in RECENT ACTIVITIES.
  // 'auto-skipped' is included: it was an inference from "no ride seen", and a ride that turns up
  // later (a Garmin session that had expired, a sync that failed) is evidence that beats it.
  // Without this, those days stayed "missed" forever and the coach planned around misses that
  // never happened. An explicit 'skipped' is the athlete's own word and is left alone.
  return plan
    .filter(e => (e.status === 'planned' || e.status === 'auto-skipped') && e.type !== 'Rest' && e.date <= today && actMap.has(e.date))
    .map(e => ({ date: e.date, status: 'completed' as const }));
};

/** Returns dates of plan entries that are 'planned', in the past, and NOT matched by any Garmin activity. */
export const detectAutoSkippedEntries = (plan: PlanEntry[]): string[] => {
  const activities = getStoredActivities();
  const activityDates = new Set(
    activities
      .filter(a => a.startTime)
      .map(a => a.startTime.slice(0, 10))
  );

  const today = localDate();

  return plan
    .filter(e => e.status === 'planned' && e.type !== 'Rest' && e.date < today && !activityDates.has(e.date))
    .map(e => e.date);
};

// ── Prompt builder ────────────────────────────────────────────────────────────

interface PauseContext {
  pausedSince: string
  pauseReason?: string
  activitiesCount: number
}

// ── Shared prompt blocks ──────────────────────────────────────────────────────
// Both the 14-day plan prompt and the free-training single-suggestion prompt describe
// the same athlete, the same workout vocabulary and the same scoring rubric — only the
// planning horizon and the output schema differ. Keeping these blocks in one place means
// a coaching tweak lands in both modes instead of silently drifting apart.

/** How to read the activity JSON — zone units, rpe/feeling scales and how to weight them. */
const ACTIVITY_DATA_NOTES = loadPrompt('shared/activity-data-notes');

/**
 * Evidence, computed from the numbers, that the athlete's HR profile is set too low.
 *
 * With zones too low every ride reads as a Z4/Z5 effort, and a model told to respect
 * recovery then prescribes easy riding forever — while the athlete, riding by feel at a
 * moderate rpe, keeps "failing" every Z2 ride it gives them. That loop is exactly what the
 * Oct-Nov 2026 server logs show (Max HR 180 configured, 191 recorded; 111 min averaging
 * 166 bpm against an LTHR of 157, at rpe 7). The prompt carried both numbers but never
 * connected them, and comparing them is the kind of arithmetic rule 20 in CLAUDE.md says to
 * do here rather than ask of the model. Empty string when nothing is off.
 */
const HR_CALIBRATION_MIN_RIDE_MIN = 60;

export const buildHrCalibrationLines = (profile: any, analysis: any): string => {
  const lines: string[] = [];
  const maxHr = profile?.maxHr;
  const lthr  = profile?.lthr;
  const peak  = analysis?.maxRecordedHr;

  if (maxHr && peak && peak > maxHr + 2) {
    lines.push(renderPrompt('shared/hr-calibration-peak', { PEAK_HR: peak, MAX_HR: maxHr }));
  }

  if (lthr) {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 90);
    // LTHR is roughly the highest heart rate an athlete can hold for about an hour, so a
    // ride of an hour or more AVERAGING above it means LTHR is set below the real value.
    const above = getStoredActivities().filter(a =>
      a.startTime && new Date(a.startTime) >= cutoff &&
      (a.durationMinutes ?? 0) >= HR_CALIBRATION_MIN_RIDE_MIN &&
      (a.averageHr ?? 0) > lthr
    );
    if (above.length > 0) {
      const ex = above[0];
      lines.push(renderPrompt('shared/hr-calibration-lthr', {
        RIDE_COUNT:      above.length,
        MIN_MINUTES:     HR_CALIBRATION_MIN_RIDE_MIN,
        EXAMPLE_DATE:    ex.startTime.slice(0, 10),
        EXAMPLE_MINUTES: ex.durationMinutes,
        EXAMPLE_HR:      ex.averageHr,
        LTHR:            lthr,
      }));
    }
  }

  // Leading newline per line: the caller appends this straight after the Zones line.
  return lines.map(l => `\n- HR CALIBRATION: ${l}`).join('');
};

/**
 * FTP and the best recent 20-minute power, as lines under HR PROFILE.
 *
 * Empty when there is no FTP and no recent ride with power: an athlete without a power meter
 * gets exactly the prompt they had before. The "may be set too low" line is the power
 * counterpart of buildHrCalibrationLines(): a 20-minute best whose 95% is clearly above the
 * FTP means the FTP is out of date, and every IF on the ride lines is then overstated.
 */
export const buildPowerProfileLines = (): string => {
  const { ftp, source } = getFtp();
  const best = getBest20MinPower();
  if (ftp == null && !hasRecentPowerRides()) return '';

  const bestText = best ? `best 20-minute power in the last 90 days: ${best.watts} W (${best.date})` : null;
  const lines: string[] = [];
  if (ftp != null) {
    lines.push(`FTP: ${ftp} W (${source === 'manual' ? 'set by the athlete' : 'from Garmin'})${bestText ? `; ${bestText}` : ''}`);
    if (best && best.watts * FTP_FROM_20MIN > ftp * 1.03) {
      lines.push(`FTP CALIBRATION: ${Math.round(best.watts * FTP_FROM_20MIN)} W (95% of that 20-minute best) is above the FTP of ${ftp} W, so the FTP is most likely set too low and every if= figure overstates the intensity. Say in loadAssessment.insight that the FTP needs updating.`);
    }
  } else {
    lines.push(`FTP: not set${bestText ? `; ${bestText}` : ''}. Without an FTP, compare power between this athlete's own rides only.`);
  }
  // Leading newline per line: the caller appends this straight after the HR calibration lines.
  return lines.map(l => `\n- ${l}`).join('');
};

/**
 * The athlete's age, as its own line above the preferences. Empty when unknown, so an athlete
 * without one gets exactly the prompt they had before. How to use it is the AGE bullet in
 * CALIBRATION_GUIDELINES (recovery spacing only, never zones or readiness).
 */
export const buildAgeLine = (): string => {
  const { age } = getAge();
  return age == null ? '' : `ATHLETE: ${age} years old\n\n`;
};

/**
 * How to weigh a daily check-in.
 *
 * Deliberately strong: a check-in is the athlete speaking directly, which is the whole
 * premise of the app. Without this the model treats it as one more data point next to HR
 * and volume, and quietly lets the numbers win.
 *
 * Mode-aware because the two modes can act on it in completely different ways. The planned
 * week can turn today into a Rest day; free mode has no day to rest and no Rest type, so
 * the same signal has to come out as a gentler session held back by coachNote. Saying
 * "make it Rest" to free mode would be an instruction it is forbidden to follow.
 */
const buildCheckinNotes = (freeMode: boolean): string =>
  renderPrompt('shared/checkin-notes', { MODE_RULES: loadPrompt(freeMode ? 'free/checkin-rules' : 'plan/checkin-rules') });

/** The six workout types and their step templates. Caller supplies the header line. */
const WORKOUT_TYPE_GUIDELINES = loadPrompt('shared/workout-types');

/**
 * How to pitch the load: match what this athlete is actually doing and feeling.
 *
 * Two-sided on purpose, and the history matters. The first version was framed as
 * "PROGRESSION GOAL … then progress from there", which biased the model toward adding load
 * whenever nothing was visibly wrong. The rewrite that replaced it swung the other way: five
 * separate instructions to hold or back off, one conditional permission to progress, and
 * "recovery signals are good" left undefined — so the model could never establish that the
 * condition for progressing was met. In production that produced twenty consecutive
 * free-mode LongRides for a fresh, once-a-week rider (Oct-Nov 2026 server logs).
 *
 * The fix is not to make progression the goal again. READINESS is an explicit, evaluable
 * check (rule 20 in CLAUDE.md): NOT READY means back off exactly as before; READY means give
 * a real stimulus. Neither is the default. Shared by both modes.
 */
const CALIBRATION_GUIDELINES = loadPrompt('shared/calibration');

/** The 0-100 execution-quality bands. Identical in both modes so scores stay comparable. */
const SCORING_RUBRIC = loadPrompt('shared/scoring-rubric');

/** Rides shaped for the prompt's ride lines (formatActivityLines): zone minutes, rpe and feeling where available. */
export const shapeRidesForPrompt = (acts: any[]): any[] => {
  const { ftp } = getFtp();
  const routeOf = routesOfRides();
  return acts.map(a => {
      const zones = parseZones(a.timeInZones);
      const base: any = {
        date:        a.startTime?.slice(0, 10) ?? '',
        durationMin: a.durationMinutes ?? 0,
        avgHr:       a.averageHr ?? 0,
        distKm:      a.distanceKm ?? 0
      };
      if (zones) {
        // Convert seconds → minutes for readability in the prompt
        base.zonesMin = {
          z1: Math.round(zones[0] / 60),
          z2: Math.round(zones[1] / 60),
          z3: Math.round(zones[2] / 60),
          z4: Math.round(zones[3] / 60),
          z5: Math.round(zones[4] / 60)
        };
      }
      // Include perceived exertion and post-ride feeling when available — these are
      // subjective athlete signals that are strong indicators of recovery state.
      // DB stores raw Garmin 0–100 values; toRpe/toFeeling convert to human-readable scale.
      // Power only on rides from a bike with a power meter; every other ride says power=n/a.
      // IF is computed here (NP / FTP) rather than asked of the model.
      const gap = hrGapMinutes(a);
      if (gap > 0) base.hrGapMin = gap;
      const followed = routeOf.get(String(a.activityId));
      if (followed) base.route = followed;
      const power = ridePower(a, ftp);
      if (power) base.power = power;
      if (a.perceivedExertion != null)    base.rpe     = toRpe(a.perceivedExertion);
      if (a.feelingAfterExercise != null) base.feeling = toFeeling(a.feelingAfterExercise);
      return base;
    });
};

/** Recent rides shaped for the prompt: zone minutes, rpe and feeling where available. */
const buildRecentActivities = (activityDays: number): any[] => {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - activityDays);
  return shapeRidesForPrompt(getStoredActivities().filter(a => a.startTime && new Date(a.startTime) >= cutoff));
};

/** "Z1: 90-120 | Z2: 121-148 | …" for the HR PROFILE block. */
const buildZoneString = (profile: any): string =>
  profile?.zones
    ? Object.entries(profile.zones)
        .map(([k, z]: [string, any]) => `${k.toUpperCase()}: ${z.min}-${z.max}`)
        .join(' | ')
    : 'Not configured';

/**
 * Preferred long-ride days + free-text goals, as prompt lines.
 * `freeMode` drops the day-scheduling line: a single dateless suggestion has no calendar to
 * place a long ride on, so telling the model to treat Saturday as a "primary candidate" is
 * an instruction it cannot act on. The UI says the same thing under those day chips.
 */
const buildPreferenceLines = (freeMode = false): { prefLine: string; goalsBlock: string } => {
  // Support multiple preferred days (new plural key) with fallback to old singular key
  const rawDays = getSetting('preferred_long_ride_days') || getSetting('preferred_long_ride_day') || '';
  const preferredDays = rawDays ? rawDays.split(',').map(d => d.trim()).filter(Boolean) : [];
  const prefLine = freeMode
    ? loadPrompt('free/preferred-days')
    : preferredDays.length > 0
    ? renderPrompt('plan/preferred-days', { DAYS: preferredDays.join(', ') })
    : loadPrompt('plan/no-preferred-days');

  const rawGoals = getSetting('user_goals') || '';
  const goalsBlock = rawGoals.trim()
    ? `\n${renderPrompt(freeMode ? 'free/athlete-goals' : 'plan/athlete-goals', { GOALS: rawGoals.trim() })}\n\n`
    : '';

  return { prefLine, goalsBlock };
};

/**
 * The athlete-data placeholders both per-call templates (plan/athlete.md, free/athlete.md)
 * share: HR profile, 90-day analysis, check-ins, training load and the ride table.
 */
const buildAthleteDataVars = (profile: any, analysis: any, recentActivities: any[], activityDays: number, freeMode = false) => ({
  MAX_HR:           profile?.maxHr ?? 'unknown',
  LTHR:             profile?.lthr ?? 'unknown',
  ZONES:            buildZoneString(profile),
  HR_CALIBRATION:   buildHrCalibrationLines(profile, analysis),
  POWER_PROFILE:    buildPowerProfileLines(),
  ATHLETE_AGE:      buildAgeLine(),
  TOTAL_RIDES:      analysis?.totalCyclingRides ?? 0,
  PEAK_HR:          analysis?.maxRecordedHr ?? 0,
  AVG_RIDE_MINUTES: analysis?.averageRideDurationMinutes ?? 0,
  CHECKINS:         buildCheckinBlock(),
  TRAINING_LOAD:    buildTrainingLoadBlock(freeMode),
  ACTIVITY_DAYS:    activityDays,
  ACTIVITIES:       formatActivityLines(recentActivities),
});

/** Pause history block — empty string when training was never paused. */
const buildPauseBlock = (pauseContext: PauseContext | undefined, today: string): string => {
  if (!pauseContext) return '';
  const pauseDays = Math.round(
    (new Date(today).getTime() - new Date(pauseContext.pausedSince).getTime()) / 86_400_000
  );
  const pauseText = renderPrompt('shared/training-pause', {
    PAUSED_SINCE: pauseContext.pausedSince,
    TODAY:        today,
    PAUSE_LENGTH: `${pauseDays} day${pauseDays !== 1 ? 's' : ''}`,
    PAUSE_REASON: pauseContext.pauseReason ? ` — reason: ${pauseContext.pauseReason}` : '',
    PAUSE_RIDES:  pauseContext.activitiesCount > 0
      ? `They recorded ${pauseContext.activitiesCount} ride(s) during the pause period.`
      : 'No rides were recorded during the pause period.',
  });
  return `${pauseText}\n\n`;
};

/**
 * The Coach's view on the Trend card ("How am I doing?") is written in the same call as the plan
 * or suggestion, as its last output key: no extra AI request, and it follows every regeneration.
 * Shared by both modes; its data block (review.service.ts) goes in the athlete turn.
 */
const COACH_VIEW = loadPrompt('shared/coach-view');
const GOAL_PHASES = loadPrompt('shared/goal-phases');

/** Set (ISO time) by the server while the last Garmin activity sync failed, deleted when one works. */
export const GARMIN_SYNC_FAILED_KEY = 'garmin_sync_failed_at';

/**
 * Whether this generation works without the latest rides: the last Garmin sync failed. Stored
 * with the result and shown on its card, like the AI fallback note. `lastSync` is when the rides
 * were last fetched (the analysis is written by every sync that works).
 */
const garminStaleness = (): GarminStale | null =>
  getSetting(GARMIN_SYNC_FAILED_KEY) ? { lastSync: getStoredAnalysis()?.updatedAt ?? null } : null;

/** The athlete's goal event with today's phase, or null (none set, or more than a week past). */
export const getGoalStatus = (today = localDate()): GoalStatus | null =>
  goalStatus(parseGoalEvent(getSetting('goal_event')), today);

/**
 * Everything in the plan prompt that never changes: the coaching role, how to read the data,
 * the workout vocabulary, the scoring rubric, the output schema and the rules.
 *
 * It lives in systemInstruction rather than in the user turn for two reasons. Gemini adheres
 * to instructions placed there more reliably than to the same text buried in a long user
 * message; and because it is byte-identical on every call, keeping it out of the per-call
 * text is what makes a shared prefix — and therefore caching — possible at all. The user turn
 * now carries only this athlete, today.
 */
const PLAN_SYSTEM_INSTRUCTION = renderPrompt('plan/system', {
  ACTIVITY_DATA_NOTES,
  COACH_VIEW,
  GOAL_PHASES,
  CHECKIN_NOTES:       buildCheckinNotes(false),
  WORKOUT_TYPE_GUIDELINES,
  CALIBRATION_GUIDELINES,
  SCORING_RUBRIC,
  STRUCTURED_WINDOW_DAYS,
  STRUCTURED_LAST_DAY: STRUCTURED_WINDOW_DAYS - 1,
  PLAN_WINDOW_DAYS,
  PLAN_LAST_DAY:       PLAN_WINDOW_DAYS - 1,
});

const buildPrompt = (previousPlan?: PlanEntry[], pauseContext?: PauseContext, activityDays = 21, pinnedTodayType?: string, coachViewBlock = NO_COACH_VIEW_BLOCK): string => {
  const today     = localDate();
  const dayOfWeek = new Date().toLocaleDateString('en-GB', { weekday: 'long', timeZone: USER_TZ });

  // Recent activities window — reduced automatically on MAX_TOKENS retry
  const allActivities    = getStoredActivities();
  const recentActivities = buildRecentActivities(activityDays);

  const profile = getStoredProfile();

  // Analysis
  const analysis = getStoredAnalysis();

  // Previous plan compliance block
  let prevBlock = '';
  if (previousPlan && previousPlan.length > 0) {
    const actMap = bestRidePerDate(allActivities);

    // Only include non-'planned' entries — future planned entries (tomorrow onwards)
    // are being regenerated and add no compliance signal.
    // This also prevents 14-day history pollution when the stored plan has scored history prepended.
    const complianceEntries = previousPlan.filter(e => e.status !== 'planned');
    if (complianceEntries.length === 0) {
      // No completed/skipped entries yet — omit the block entirely
      prevBlock = '';
    } else {
    const lines = complianceEntries.map(e => {
      const dow = new Date(e.date + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short' });

      if (e.status === 'completed') {
        const act = actMap.get(e.date);
        let actDetail = '';
        if (act) {
          actDetail = describeRideForScoring(act);
        }

        if (e.executionScore != null) {
          // Already scored — show existing score, do NOT re-score
          return `- ${e.date} (${dow}): ${e.type} → SCORED ${e.executionScore}/100${actDetail ? ` — ${actDetail}` : ''}${e.executionNote ? ` — "${e.executionNote}"` : ''}`;
        } else {
          // Needs AI scoring — include full activity data
          return `- ${e.date} (${dow}): ${e.type} → NEEDS SCORING${actDetail ? ` — activity: ${actDetail}` : ' — no activity data'}`;
        }
      }

      if (e.status === 'skipped')      return `- ${e.date} (${dow}): ${e.type} → SKIPPED (explicit)`;
      if (e.status === 'auto-skipped') return `- ${e.date} (${dow}): ${e.type} → AUTO-SKIPPED`;

      // Unreachable: complianceEntries filters out 'planned' entries
      return `- ${e.date} (${dow}): ${e.type} → ${e.status}`;
    });

    prevBlock = `PREVIOUS PLAN COMPLIANCE:\n${lines.join('\n')}\n\n`;
    } // end else (complianceEntries.length > 0)
  }

  // Future planned workouts — shown to the AI so it keeps them stable
  let plannedBlock = '';
  if (previousPlan && previousPlan.length > 0) {
    // Today is included: diffPlans counts a change to today, so PLAN STABILITY and changeNote
    // must cover it too. With today left out, a model turned today's LongRide into Rest and
    // wrote "I kept every scheduled day" — true of the list it saw, false on the athlete's
    // screen, where the changed-days list showed exactly that change. A pinned today has its
    // own MANDATORY line below, so its stale entry is left out.
    const futurePlanned = previousPlan.filter(e =>
      e.status === 'planned' && (e.date > today || (e.date === today && !pinnedTodayType))
    );
    const lines = futurePlanned.map(e => {
      const dow = new Date(e.date + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short' });
      return `- ${e.date} (${dow}): ${e.type}`;
    });
    if (pinnedTodayType) {
      const todayDow = new Date(today + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short' });
      lines.unshift(`- ${today} (${todayDow}): ${pinnedTodayType} ← RESCHEDULED BY USER — MANDATORY`);
    }
    if (lines.length > 0) {
      plannedBlock = `EXISTING SCHEDULED WORKOUTS (keep unless explicitly justified — see the PLAN STABILITY rule):\n${lines.join('\n')}\n\n`;
    }
  } else if (pinnedTodayType) {
    const todayDow = new Date(today + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short' });
    plannedBlock = `EXISTING SCHEDULED WORKOUTS (keep unless explicitly justified — see the PLAN STABILITY rule):\n- ${today} (${todayDow}): ${pinnedTodayType} ← RESCHEDULED BY USER — MANDATORY\n\n`;
  }

  const pinnedTodayBlock = pinnedTodayType
    ? `${renderPrompt('plan/pinned-today', { TODAY: today, TYPE: pinnedTodayType })}\n\n`
    : '';

  const { prefLine, goalsBlock } = buildPreferenceLines();
  const pauseBlock = buildPauseBlock(pauseContext, today);

  // A pinned type is stated twice on purpose — once up front, and once as the last thing the
  // model reads before answering. It is the only instruction here that overrides the data.
  const pinnedTail = pinnedTodayType
    ? `\n${renderPrompt('plan/pinned-reminder', { TODAY: today, TYPE: pinnedTodayType })}\n`
    : '';

  return renderPrompt('plan/athlete', {
    TODAY:               today,
    DAY_OF_WEEK:         dayOfWeek,
    PREFERRED_DAYS:      prefLine,
    GOALS_BLOCK:         goalsBlock,
    GOAL_EVENT:          goalEventBlock(getGoalStatus(today), PLAN_WINDOW_DAYS),
    PAUSE_BLOCK:         pauseBlock,
    PREVIOUS_ASSESSMENT: buildPreviousAssessmentBlock(),
    COMPLIANCE:          prevBlock,
    PINNED_TODAY:        pinnedTodayBlock,
    SCHEDULED:           plannedBlock,
    ...buildAthleteDataVars(profile, analysis, recentActivities, activityDays),
    COACH_VIEW_DATA:     coachViewBlock,
    PINNED_REMINDER:     pinnedTail,
  });
};

/**
 * The COACH'S VIEW DATA block for this generation. Its coach-score figures need the score of each
 * ride: the free suggestion it completed, or the plan day it completed (the ride bestRidePerDate()
 * picks, as classifyCompletedEntries() does).
 *
 * `include` is false on a retry after a truncated answer: the view is then left out (the previous
 * one stays) so the whole output budget goes to the plan. A failure here never costs the plan
 * either; the block then says the data is unavailable, never that there are too few rides.
 */
const coachViewContext = (include = true): { ctx: CoachViewContext | null; block: string } => {
  if (!include) return { ctx: null, block: coachViewOffBlock('it is left out of this answer to keep it short') };
  try {
    const scores = new Map<string, number>();
    for (const s of getFreeSuggestionHistory(50)) {
      if (s.completedActivityId && s.executionScore != null) scores.set(String(s.completedActivityId), s.executionScore);
    }
    // Plan days: the stored plan only reaches 14 days back, so its scores are also kept in
    // plan_score (written here, so every scored day passes through at least once before it
    // leaves the plan), and read back from there.
    const best = bestRidePerDate(getStoredActivities());
    const planScores: Array<{ date: string; activityId: string; score: number }> = [];
    for (const e of (getStoredRecommendation()?.weeklyPlan ?? []) as PlanEntry[]) {
      const ride = e?.status === 'completed' && e.executionScore != null ? best.get(e.date) : null;
      if (ride) planScores.push({ date: e.date, activityId: String(ride.activityId), score: e.executionScore! });
    }
    if (planScores.length) rememberPlanScores(planScores);
    for (const [activityId, score] of getPlanScoresByActivity()) scores.set(activityId, score);
    const ctx = buildCoachViewContext(a => scores.get(String(a.activityId)) ?? null);
    return { ctx, block: ctx?.block ?? NO_COACH_VIEW_BLOCK };
  } catch (err: any) {
    logger.warn(`[Coach view] could not build its data: ${err?.message ?? err}`);
    return { ctx: null, block: coachViewOffBlock('its data is not available this time') };
  }
};

// ── Main generation function ──────────────────────────────────────────────────

/**
 * At most one plan generation runs at a time.
 *
 * Six paths can start one — manual refresh, skip, reschedule, resume, activity sync and the
 * hourly auto-check — and most of them fire without awaiting. An ordinary app launch alone
 * triggers two (the backend's startup auto-check and the dashboard's own Garmin sync), which
 * means two full Gemini calls that both write recommendation.id=1. A second caller joins the
 * run already in flight instead of starting its own.
 */
let planGenerationInFlight: Promise<any> | null = null;

/** The running generation's abort switch per mode, set by _generatePlan() / _generateFree(). */
const generationAborts: { plan: AbortController | null; free: AbortController | null } = { plan: null, free: null };

/**
 * What the running run (or its queued follow-up) was for beyond "look again": a resume's pause
 * context, a move to today's pinned type. A cancel must not lose them, or the next plan forgets
 * the pause or replaces the workout the athlete moved to today; cancelGeneration() hands them
 * to the next run as a carry. A pin only holds on the day it was made.
 */
interface PlanRunArgs { pauseContext?: PauseContext; pinnedTodayType?: string; day: string }
let runningPlanArgs: PlanRunArgs | null = null;
let planCarry: PlanRunArgs | null = null;
let runningFreePause: PauseContext | undefined;
let freeCarry: PauseContext | undefined;

/**
 * The athlete stops an update: the running Gemini request (or the wait before its retry) is
 * aborted and nothing is written, so the plan or suggestion on screen stays. A queued follow-up
 * run goes too; whatever it was for (a check-in, a rating) is stored and read by the next
 * generation. A refresh's "the athlete asked for another one" is forgotten: they changed their
 * mind. Returns whether anything was running.
 */
export const cancelGeneration = (mode: 'plan' | 'free'): boolean => {
  const abort = generationAborts[mode];
  let cancelled = false;
  if (mode === 'plan') {
    const pauseContext    = planFollowUp?.pauseContext    ?? (abort ? runningPlanArgs?.pauseContext : undefined);
    const pinnedTodayType = planFollowUp?.pinnedTodayType ?? (abort ? runningPlanArgs?.pinnedTodayType : undefined);
    if (pauseContext || pinnedTodayType) planCarry = { pauseContext, pinnedTodayType, day: localDate() };
    if (planFollowUp) { planFollowUp = null; cancelled = true; }
  } else {
    const pauseContext = freeFollowUp?.pauseContext ?? (abort ? runningFreePause : undefined);
    if (pauseContext) freeCarry = pauseContext;
    if (freeFollowUp) { freeFollowUp = null; cancelled = true; }
    rejectedSuggestionIds.clear();
  }
  if (abort && !abort.signal.aborted) { abort.abort(); cancelled = true; }
  if (cancelled) logger.info(`[Gemini] ${mode === 'plan' ? 'Plan generation' : 'Free suggestion'} cancelled by the athlete`);
  return cancelled;
};

/** True while a plan or free suggestion is being generated — lets the API tell the UI the truth. */
export const isGenerationInFlight = (): boolean =>
  planGenerationInFlight !== null || freeGenerationInFlight !== null ||
  planFollowUpPromise !== null || freeFollowUpPromise !== null;

/**
 * A caller that just changed something (a check-in, a rating, a skip, a move, a resume) cannot
 * simply join a run that is already going: that run's prompt was built before the change, so
 * its answer ignores it. Such callers pass `afterChange`, and get ONE follow-up run that starts
 * when the current one ends, built from the plan as it is then. Several changes during one
 * run share that single follow-up. Automatic triggers keep joining, so an ordinary launch does
 * not cost an extra call.
 */
export interface GenerateOptions { afterChange?: boolean }

let planFollowUp: { pauseContext?: PauseContext; pinnedTodayType?: string } | null = null;
let planFollowUpPromise: Promise<any> | null = null;

export const generateRecommendation = (previousPlan?: PlanEntry[], pauseContext?: PauseContext, pinnedTodayType?: string, opts: GenerateOptions = {}): Promise<any> => {
  if (planGenerationInFlight) {
    if (!opts.afterChange) {
      logger.info('[Gemini] Plan generation already in flight — joining it instead of starting a second');
      return planGenerationInFlight;
    }
    planFollowUp = {
      pauseContext:    pauseContext    ?? planFollowUp?.pauseContext,
      pinnedTodayType: pinnedTodayType ?? planFollowUp?.pinnedTodayType,
    };
    if (!planFollowUpPromise) {
      logger.info('[Gemini] Plan generation in flight but the plan just changed — queuing one follow-up run');
      planFollowUpPromise = planGenerationInFlight.catch(() => undefined).then(() => {
        const args = planFollowUp;
        planFollowUp = null;
        planFollowUpPromise = null;
        // Dropped by cancelGeneration(): rejected, not resolved, so no caller stamps
        // gemini_last_generated for a run that never happened (that held off the next one 23h).
        if (!args) throw new GenerationCancelledError();
        return generateRecommendation(getStoredRecommendation()?.weeklyPlan, args.pauseContext, args.pinnedTodayType);
      });
    }
    return planFollowUpPromise;
  }
  if (planCarry) {
    pauseContext ??= planCarry.pauseContext;
    if (!pinnedTodayType && planCarry.day === localDate()) pinnedTodayType = planCarry.pinnedTodayType;
    planCarry = null;
  }
  runningPlanArgs = { pauseContext, pinnedTodayType, day: localDate() };
  planGenerationInFlight = _generatePlan(previousPlan, pauseContext, pinnedTodayType)
    .finally(() => { planGenerationInFlight = null; runningPlanArgs = null; });
  return planGenerationInFlight;
};

/**
 * Could anything in the data make the athlete NOT READY (the READINESS check in calibration.md)?
 * The FREQUENCY check in code only calls "fewer rides than RIDES PER WEEK" wrong when the answer
 * is no: deciding NOT READY is the model's judgement, so every signal it may have used counts.
 */
const readinessInDoubt = (today: string, pauseContext: PauseContext | undefined, parsed: any, plan: PlanEntry[]): boolean => {
  if (pauseContext) return true;
  const dayOffset = (n: number): string => {
    const d = new Date(today + 'T12:00:00');
    d.setDate(d.getDate() + n);
    return localDate(d);
  };
  if (getCheckinsSince(dayOffset(-2)).some(c => c.feeling <= 2)) return true;
  const since = dayOffset(-3);
  const hardRated = getStoredActivities().some(a => a.startTime && a.startTime.slice(0, 10) >= since && (
    (a.perceivedExertion != null && toRpe(a.perceivedExertion) >= 8) ||
    (a.feelingAfterExercise != null && toFeeling(a.feelingAfterExercise) <= 2)
  ));
  if (hardRated) return true;
  const weekAgo = dayOffset(-7);
  const lowStored = plan.some(e => e.date >= weekAgo && e.executionScore != null && e.executionScore < 60);
  const newScores = [
    ...(Array.isArray(parsed?.executionScores) ? parsed.executionScores.map((s: any) => s?.score) : []),
    parsed?.weeklyPlan?.[0]?.executionScore,
  ];
  return lowStored || newScores.some(n => typeof n === 'number' && n < 60);
};

const _generatePlan = async (previousPlan?: PlanEntry[], pauseContext?: PauseContext, pinnedTodayType?: string): Promise<any> => {
  const key = getGeminiKey();
  if (!key) throw new Error('GEMINI_KEY_NOT_CONFIGURED');
  const abort = new AbortController();
  generationAborts.plan = abort;
  try {
    // Retry with progressively smaller activity windows if Gemini truncates the response
    const ACTIVITY_WINDOWS = [21, 14, 10];
    const models = getModelChain();

    // Set once the model broke a STRICT RULE that is checked in code (plan-rules.ts). Only one
    // second chance: the answer that comes with it is stored whatever it says, so a stubborn
    // model costs one extra call, never a loop. It stays set through a truncation retry.
    let correction: string | undefined;

    for (const activityDays of ACTIVITY_WINDOWS) {
      let result = await _attemptGeneration(previousPlan, pauseContext, activityDays, models, pinnedTodayType, activityDays === ACTIVITY_WINDOWS[0], abort.signal, correction);
      if (!result.truncated && result.violations && !correction) {
        logger.warn(`[Gemini] Plan broke ${result.violations.length} strict rule(s), asking once more:\n  ${result.violations.join('\n  ')}`);
        correction = renderPrompt('plan/rule-correction', {
          VIOLATIONS:     result.violations.map(v => `- ${v}`).join('\n'),
          PREVIOUS_TYPES: result.previousTypes ?? '',
        });
        // The first answer was a complete plan: it is stored after all when the second chance
        // fails or comes back cut off, rather than losing the update (and, on a 429, a day).
        const first = result;
        try {
          result = await _attemptGeneration(previousPlan, pauseContext, activityDays, models, pinnedTodayType, activityDays === ACTIVITY_WINDOWS[0], abort.signal, correction);
        } catch (err: any) {
          if (isGenerationCancelled(err) || abort.signal.aborted) throw err;
          logger.warn(`[Gemini] Rule correction failed (${err.message}), storing the first answer`);
          return first.accept();
        }
        if (result.truncated) {
          logger.warn('[Gemini] Rule correction was cut off, storing the first answer');
          return first.accept();
        }
      }
      if (result.truncated) {
        logger.warn(`[Gemini] Response truncated (MAX_TOKENS) with ${activityDays}-day window — retrying with fewer activities`);
        continue;
      }
      return result.value;
    }
    throw new Error('[Gemini] Response truncated even with minimal activity window (10 days). Try a model with higher output limits.');
  } finally {
    if (generationAborts.plan === abort) generationAborts.plan = null;
  }
};

const _attemptGeneration = async (
  previousPlan: PlanEntry[] | undefined,
  pauseContext: PauseContext | undefined,
  activityDays: number,
  models: string[],
  pinnedTodayType?: string,
  withCoachView = true,
  signal?: AbortSignal,
  correction?: string
): Promise<
  | { truncated: true }
  | { truncated: false; value: any; violations?: undefined; previousTypes?: undefined; accept?: undefined }
  | { truncated: false; value?: undefined; violations: string[]; previousTypes: string; accept: () => any }
> => {
  const key = getGeminiKey()!;
  const coachView = coachViewContext(withCoachView);
  // The day the prompt calls TODAY. The answer can arrive minutes later, past midnight; dating
  // it by the clock then moved every workout one day on.
  const promptDay = localDate();
  // Whether this prompt lacks the latest rides, as it stood when the prompt was built: a sync that
  // ends during the call must not decide the note on a plan written from the older data.
  const stale = garminStaleness();
  // A rule correction (see _generatePlan) is the last thing the model reads, after the pinned reminder.
  const prompt = buildPrompt(previousPlan, pauseContext, activityDays, pinnedTodayType, coachView.block)
    + (correction ? `\n${correction}\n` : '');

  // ── Log outgoing prompt ───────────────────────────────────────────────────────
  logger.info('\n' + '═'.repeat(72));
  logger.info('[Gemini] ── PROMPT SENT ─────────────────────────────────────────────');
  logger.info('─'.repeat(72));
  logger.info(prompt);
  logger.info('─'.repeat(72) + '\n');

  logger.info(`[Gemini] Model: ${models.join(' → ')} | system instruction: ${PLAN_SYSTEM_INSTRUCTION.length} chars (static, not repeated here)`);

  const { response, model: answeredBy } = await callGeminiWithFallback('Plan generation', models, key, model => ({
    systemInstruction: { parts: [{ text: PLAN_SYSTEM_INSTRUCTION }] },
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      // Plan stability is an explicit goal of the prompt; 0.4 sampled against it.
      temperature: 0.2,
      maxOutputTokens: 16384,
      thinkingConfig: thinkingConfigFor(model)
    }
  }), true, FALLBACK_AFTER_MS, signal);

  const candidate  = response.data?.candidates?.[0];
  const parts: any[] = candidate?.content?.parts || [];
  const rawText: string = parts.map((p: any) => p.text ?? '').join('');

  const finishReason = candidate?.finishReason ?? 'unknown';

  // ── Log raw response ──────────────────────────────────────────────────────────
  logger.info('[Gemini] ── RAW RESPONSE ────────────────────────────────────────────');
  logger.info(`[Gemini] finishReason: ${finishReason} | length: ${rawText.length} chars | activityDays: ${activityDays}`);
  logger.info('─'.repeat(72));
  logger.info(rawText ?? '(empty)');
  logger.info('─'.repeat(72) + '\n');

  // Response was cut short — signal to the caller to retry with less context. Checked before
  // the empty-text check: when thinking uses up the token budget the answer can be cut off
  // before a single character, and that is exactly the case a smaller window fixes.
  if (finishReason === 'MAX_TOKENS') {
    return { truncated: true };
  }

  if (!rawText) throw new Error('Empty response from Gemini API');

  let parsed: any;
  try {
    parsed = JSON.parse(rawText);
  } catch (e) {
    throw new Error(`Gemini returned invalid JSON (${rawText.length} chars, finishReason: ${finishReason}):\n${rawText}`);
  }

  // Everything from here on works on the answer and the plan as stored NOW. A function, so the
  // first answer can be stored later after all (see _generatePlan(): a rule correction that fails
  // falls back on it), reading the live plan again at that moment rather than a stale copy.
  // `checkRules` false stores the answer whatever the code-checked STRICT RULES say.
  const apply = (checkRules: boolean): { value: any; violations?: undefined; previousTypes?: undefined } | { value?: undefined; violations: string[]; previousTypes: string } => {
    // Validate required fields
    if (!Array.isArray(parsed?.weeklyPlan) || parsed.weeklyPlan.length !== PLAN_WINDOW_DAYS) {
      throw new Error(`weeklyPlan must be an array of ${PLAN_WINDOW_DAYS} entries, got ${parsed?.weeklyPlan?.length}`);
    }
    // Every day's type, not only today's: an unknown type ("Recovery", "Endurance") used to be
    // stored as-is, could never be synced and rendered as a raw string. Spelling variants
    // ("VO2 Max", "Long Ride") are normalised; anything else fails the generation, which leaves
    // the previous plan in place rather than storing a broken one.
    const dayTypes = parsed.weeklyPlan.map((e: any, i: number) => {
      const t = normalizeWorkoutType(e?.type);
      if (!t) throw new Error(`Invalid weeklyPlan[${i}].type: ${e?.type}`);
      return t;
    });
    // today.type is only a cross-check — weeklyPlan[0] is authoritative (see upsert below).
    if (!normalizeWorkoutType(parsed?.today?.type)) {
      logger.warn(`[Gemini] today.type "${parsed?.today?.type}" is not a valid type — using weeklyPlan[0] (${dayTypes[0]})`);
    }

    // A reschedule to today is a direct athlete instruction; the prompt states it twice, and
    // this makes it true even when the model ignores it. The model's structure was written for
    // the type it chose, so it is dropped — sync then uses the built-in structure for the
    // pinned type rather than, say, a LongRide's steps under a Threshold name.
    const pinned = pinnedTodayType ? normalizeWorkoutType(pinnedTodayType) : null;
    if (pinned && dayTypes[0] !== pinned) {
      logger.warn(`[Gemini] Model ignored the pinned type for today (${dayTypes[0]} instead of ${pinned}) — enforcing ${pinned}`);
      dayTypes[0] = pinned;
      parsed.weeklyPlan[0].structure = null;
    }

    // The goal event's day is a Rest entry that names it: the event is the ride, and nothing is
    // synced for it. Enforced like the pinned type (the prompt says it too), except over a pin:
    // a workout the athlete moved onto that day is their own call.
    const goal = getGoalStatus(promptDay);
    const eventIndex = goal && goal.daysToGo >= 0 && goal.daysToGo < PLAN_WINDOW_DAYS && !(pinned && goal.daysToGo === 0)
      ? goal.daysToGo : -1;
    if (eventIndex >= 0 && dayTypes[eventIndex] !== 'Rest') {
      logger.warn(`[Gemini] Model planned ${dayTypes[eventIndex]} on the goal event's day (${goal!.date}) — making it the event`);
      dayTypes[eventIndex] = 'Rest';
      parsed.weeklyPlan[eventIndex].structure = null;
      parsed.weeklyPlan[eventIndex].reason = `Event day: ${goal!.name}.`;
    }

    // Dates come from the calendar, not the model: weeklyPlan[i] is today + i by definition.
    // A model that started a day late or skipped a date would otherwise shift every workout
    // onto the wrong day, and the status merge below would attach to the wrong entries.
    const planDates = parsed.weeklyPlan.map((_: any, i: number) => {
      const d = new Date(promptDay + 'T12:00:00');
      d.setDate(d.getDate() + i);
      return localDate(d);
    });
    const shifted = parsed.weeklyPlan.filter((e: any, i: number) => e?.date !== planDates[i]).length;
    if (shifted > 0) {
      logger.warn(`[Gemini] ${shifted} weeklyPlan date(s) did not match today + index — corrected`);
    }

    // Status + score preservation reads the plan as it stands RIGHT NOW, not the snapshot this
    // call opened with. The Gemini round trip takes many seconds, and a skip, a reschedule or a
    // completed-ride classification committed in the meantime would otherwise be silently
    // overwritten by the stale snapshot. `previousPlan` remains the prompt's view of the world;
    // the database is the authority on what actually happened.
    const livePlan     = getStoredRecommendation()?.weeklyPlan as PlanEntry[] | undefined;
    const statusSource = livePlan ?? previousPlan ?? [];
    const prevEntryMap = new Map<string, PlanEntry>();
    statusSource.forEach(e => prevEntryMap.set(e.date, e));
    // What the prompt showed. A day whose type differs between this and the live plan was moved
    // by the athlete while the model was answering; the model never saw that move.
    const promptEntryMap = new Map<string, PlanEntry>();
    (previousPlan ?? []).forEach(e => promptEntryMap.set(e.date, e));

    // Merge into the new plan window:
    //  - Preserve non-planned statuses (completed/skipped/auto-skipped)
    //  - Preserve existing executionScores (never re-score an already-scored entry)
    //  - Apply new AI-generated scores for entries that just became completed (today's dates in new plan)
    // Days the model did not decide (for the rule check below).
    const locked: boolean[] = [];
    const weeklyPlan: PlanEntry[] = parsed.weeklyPlan.map((e: any, i: number) => {
      const date          = planDates[i];
      const prev          = prevEntryMap.get(date);
      const status        = (prev && prev.status !== 'planned') ? prev.status : 'planned';
      const alreadyScored = prev?.executionScore != null;
      // A score only belongs on a day a ride completed. One the model wrote on a planned day was
      // kept as "already scored" and blocked the real score after the ride.
      const scorable      = status === 'completed';
      // The type stays what it was when the day is already done or skipped (the history must keep
      // what was planned, not whatever the model wrote over it), and when the athlete moved it
      // during this call (otherwise a reschedule committed mid-flight is silently undone).
      const seen          = promptEntryMap.get(date);
      const movedMidCall  = !!(prev && seen && prev.status === 'planned' && prev.type !== seen.type);
      const keepPrevType  = !!prev && (status !== 'planned' || movedMidCall);
      const type          = keepPrevType ? prev!.type : dayTypes[i];
      locked[i] = keepPrevType || (i === 0 && !!pinned) || i === eventIndex;

      // A structure only where something will actually be ridden from it: a planned, non-Rest
      // day inside the structured window. sanitizeStructure removes dead blocks, fixes bad
      // zones/types/durations and recomputes totalMinutes (the model rounds inconsistently).
      // The model's structure only fits the model's type; a kept type gets the built-in one at sync.
      const structure = (type !== 'Rest' && i < STRUCTURED_WINDOW_DAYS && status === 'planned' && type === dayTypes[i])
        ? sanitizeStructure(e.structure, type)
        : null;

      return {
        date,
        type,
        reason:         keepPrevType ? (prev!.reason ?? '') : (typeof e.reason === 'string' ? e.reason : ''),
        status,
        executionScore: alreadyScored
                          ? prev!.executionScore!
                          : (scorable && typeof e.executionScore === 'number' ? e.executionScore : null),
        executionNote:  alreadyScored
                          ? (prev!.executionNote ?? null)
                          : (scorable && typeof e.executionNote === 'string' ? e.executionNote : null),
        structure
      };
    });

    // ── STRICT RULES checked in code (plan-rules.ts) ──────────────────────────
    // Before anything is stored: a first answer that breaks them is asked for again.
    const violations = planRuleViolations(
      weeklyPlan.map((e, i): RuleDay => ({
        date: e.date, type: e.type, locked: locked[i], event: i === eventIndex,
        skipped: e.status === 'skipped' || e.status === 'auto-skipped',
      })),
      {
        ridesToPlan:  rideFrequency(getStoredActivities().filter(a => a.startTime), promptDay).ridesToPlan,
        belowAllowed: parsed.loadAssessment?.fatigue !== 'low' || readinessInDoubt(promptDay, pauseContext, parsed, statusSource),
      }
    );
    if (violations.length > 0) {
      if (checkRules) {
        return {
          violations,
          previousTypes: weeklyPlan.map(e => `${e.date} ${e.type}`).join(', '),
        };
      }
      logger.warn(`[Gemini] Storing a plan that breaks ${violations.length} strict rule(s):\n  ${violations.join('\n  ')}`);
    }

    // ── Merge AI execution scores with past entries (scored history) ───────────
    // The AI returns executionScores[] for entries marked "NEEDS SCORING" in the compliance block.
    // Those dates are BEFORE today and NOT in the new weeklyPlan window — we keep them as
    // scored history prepended to the plan so that future AI calls have full execution context.
    const newPlanDates = new Set(weeklyPlan.map(e => e.date));
    const scoredMap    = new Map<string, { score: number; note: string }>();
    if (Array.isArray(parsed.executionScores)) {
      for (const s of parsed.executionScores) {
        if (s.date && typeof s.score === 'number') {
          scoredMap.set(s.date, { score: s.score, note: typeof s.note === 'string' ? s.note : '' });
        }
      }
    }
    if (scoredMap.size > 0) {
      logger.info(`[Gemini] executionScores received for: ${[...scoredMap.keys()].join(', ')}`);
    }

    // Keep ALL past entries from the last 14 days (any status), with AI scores applied where
    // scored. Rest days never reach 'completed' (no Garmin activity to match against a rest
    // day), so filtering to status === 'completed' here would silently drop every past Rest
    // day once it scrolls out of the forward window — invisible with a rolling "today onwards"
    // display, but a permanent, refresh-proof gap once the frontend renders a fixed calendar
    // week that includes days before today.
    const histCutoff = new Date();
    histCutoff.setDate(histCutoff.getDate() - 14);
    const histCutoffStr = localDate(histCutoff);

    const pastEntries: PlanEntry[] = statusSource
      .filter(e => !newPlanDates.has(e.date) && e.date >= histCutoffStr)
      .map(e => {
        const s = e.status === 'completed' ? scoredMap.get(e.date) : undefined;
        return {
          ...e,
          executionScore: e.executionScore != null ? e.executionScore : (s ? s.score : null),
          executionNote:  e.executionNote  != null ? e.executionNote  : (s ? s.note  : null),
          structure:      null   // past entries: no workout structure needed
        };
      });

    // Fallback: if the AI put today's score in executionScores[] instead of weeklyPlan[0],
    // apply it here. This handles AI non-compliance with the schema instruction.
    if (weeklyPlan.length > 0 && weeklyPlan[0].status === 'completed' && weeklyPlan[0].executionScore == null) {
      const todayScore = scoredMap.get(weeklyPlan[0].date);
      if (todayScore) {
        weeklyPlan[0].executionScore = todayScore.score;
        weeklyPlan[0].executionNote  = todayScore.note || null;
        logger.info(`[Gemini] executionScores[] fallback applied for today (${weeklyPlan[0].date}): score=${todayScore.score}`);
      }
    }

    // Full plan = past entries (any status, last 14 days) + new forward window (today onwards)
    const fullPlan = [...pastEntries, ...weeklyPlan];

    // weeklyPlan[0] is the authoritative source for today — always sync root fields to it
    // so the "Today's Recommendation" chip never diverges from the week grid.
    const todayEntry = weeklyPlan[0];
    // Diffed against the plan as the athlete last saw it, which is what statusSource holds.
    const changedEntries = diffPlans(statusSource, weeklyPlan);
    if (changedEntries.length > 0) {
      logger.info(`[Gemini] Plan changes: ${changedEntries.map(c => `${c.date} ${c.from}->${c.to}`).join(', ')}`);
    } else {
      logger.info('[Gemini] Plan changes: none — every scheduled day kept its type');
    }

    upsertRecommendation({
      workoutType:   todayEntry.type,
      reason:        todayEntry?.reason  || parsed?.today?.reason || '',
      // The UI colours priority by class name, so only the three known values get through.
      priority:      ['high', 'medium', 'low'].includes(parsed?.today?.priority) ? parsed.today.priority : 'medium',
      weeklyPlan:    fullPlan,
      nextWeekFocus: typeof parsed.nextWeekFocus === 'string' ? parsed.nextWeekFocus : null,
      changeNote:    typeof parsed.changeNote === 'string' ? parsed.changeNote : null,
      changedEntries,
      loadAssessment: parsed.loadAssessment,
      aiFallback: aiFallbackOf(answeredBy, failuresOf(models)),
      garminStale: stale
    });
    storeCoachView(parsed.coachView, coachView.ctx, answeredBy);

    // ── Log parsed result summary ─────────────────────────────────────────────────
    logger.info('[Gemini] ── PARSED RESULT ───────────────────────────────────────────');
    logger.info(`  Today:    ${todayEntry.type} (priority: ${parsed?.today?.priority ?? "?"})`);
    logger.info(`  Reason:   ${todayEntry.reason}`);
    logger.info(`  Fatigue:  ${parsed.loadAssessment?.fatigue}  |  Trend: ${parsed.loadAssessment?.weeklyLoadTrend}`);
    logger.info(`  Insight:  ${parsed.loadAssessment?.insight}`);
    if (pastEntries.length > 0) {
      logger.info(`  Past entries (${pastEntries.length}):`);
      pastEntries.forEach(e =>
        logger.info(`    ${e.date}  ${e.type.padEnd(10)}  [${e.status}]  score=${e.executionScore ?? 'null'}  ${e.executionNote ?? ''}`)
      );
    }
    logger.info(`  New plan (${weeklyPlan.length} entries):`);
    weeklyPlan.forEach(e =>
      logger.info(`    ${e.date}  ${e.type.padEnd(10)}  [${e.status}]  ${e.reason}`)
    );
    logger.info(`  Next week focus: ${parsed.nextWeekFocus ?? '(none)'}`);
    logger.info('═'.repeat(72) + '\n');

    return { value: getStoredRecommendation() };
  };

  const first = apply(!correction);
  return first.violations
    ? { truncated: false, violations: first.violations, previousTypes: first.previousTypes, accept: () => apply(false).value }
    : { truncated: false, value: first.value };
};

// ── Free training mode ────────────────────────────────────────────────────────
// Free mode swaps the 14-day calendar for a single, dateless "next workout" suggestion.
// The athlete rides it whenever it suits them, so the AI gets no schedule to plan against —
// instead it answers one question: given everything up to now, what is the best next session?
// It reuses the same athlete context, workout vocabulary and scoring rubric as the plan
// prompt, so a rider switching modes keeps the same coaching voice and the same score scale.

/** How many past suggestions are shown to the AI as compliance context. */
const FREE_HISTORY_DEPTH = 8;

export const isFreeTrainingMode = (): boolean => getSetting('free_training_mode') === '1';

/**
 * Finds the ride that answers a synced free suggestion: the first activity on or after the
 * date it was scheduled for. Free mode has no fixed day, so unlike the plan's strict
 * same-date match this deliberately looks forward — the athlete may sync on Monday and
 * ride on Wednesday, and that is still the session they were given.
 * Prefers a Velomate-named activity on that date, else the longest ride of that day.
 */
export const findRideForFreeSuggestion = (syncedForDate: string, syncedAt?: string | null): any | null => {
  const today = localDate();
  // A ride that started before the sync cannot be the answer to it: the usual day is "ride in
  // the morning, which completes suggestion N; sync N+1 at noon", and that morning ride used to
  // complete N+1 on the next sync. startTime is local time, so syncedAt (UTC) is converted.
  const syncedAtLocal = syncedAt ? localDateTime(new Date(syncedAt)) : null;
  const candidates = getStoredActivities()
    .filter(a => a.startTime)
    .filter(a => {
      const d = a.startTime.slice(0, 10);
      return d >= syncedForDate && d <= today &&
        (!syncedAtLocal || normalizeStartTime(a.startTime) >= syncedAtLocal);
    })
    .sort((a, b) => a.startTime.localeCompare(b.startTime));

  if (candidates.length === 0) return null;

  // Restrict to the earliest day that has a ride, then pick the best ride of that day.
  const firstDate = candidates[0].startTime.slice(0, 10);
  const sameDay   = candidates.filter(a => a.startTime.slice(0, 10) === firstDate);
  return sameDay.reduce((best, a) => {
    const aIsApp    = isAppActivity(a.name);
    const bestIsApp = isAppActivity(best.name);
    if (aIsApp && !bestIsApp) return a;
    if (aIsApp === bestIsApp && a.durationMinutes > best.durationMinutes) return a;
    return best;
  }, sameDay[0]);
};

/** One compliance line per past suggestion, mirroring the plan prompt's format. */
const buildFreeHistoryBlock = (
  history: FreeSuggestion[],
  current: FreeSuggestion | null
): string => {
  const activityById = new Map(getStoredActivities().map(a => [String(a.activityId), a]));

  const describeRide = (s: FreeSuggestion): string => {
    const act = s.completedActivityId ? activityById.get(String(s.completedActivityId)) : null;
    if (!act) return '';
    return describeRideForScoring(act);
  };

  const line = (s: FreeSuggestion): string => {
    const suggested = `${s.workoutType} — suggested ${s.generatedAt.slice(0, 10)}`;
    const synced    = s.syncedForDate ? `, synced for ${s.syncedForDate}` : ', never synced';

    if (s.status === 'completed') {
      const ride = describeRide(s);
      const when = s.completedDate ? `, ridden ${s.completedDate}` : '';
      if (s.executionScore != null) {
        return `- [id ${s.id}] ${suggested}${synced}${when} → SCORED ${s.executionScore}/100${ride ? ` — ${ride}` : ''}${s.executionNote ? ` — "${s.executionNote}"` : ''}`;
      }
      return `- [id ${s.id}] ${suggested}${synced}${when} → NEEDS SCORING${ride ? ` — activity: ${ride}` : ' — no activity data'}`;
    }
    if (s.status === 'dismissed')  return `- [id ${s.id}] ${suggested}${synced} → NOT RIDDEN (athlete moved on without doing it)`;
    if (s.status === 'superseded') return `- [id ${s.id}] ${suggested}${synced} → REPLACED (athlete asked for a different suggestion)`;
    return `- [id ${s.id}] ${suggested}${synced} → ${s.status.toUpperCase()}`;
  };

  const lines: string[] = [];
  if (current) {
    const syncState = current.syncedForDate
      ? `synced to Garmin for ${current.syncedForDate} but not yet ridden`
      : 'not yet synced or ridden';
    lines.push(`- [id ${current.id}] ${current.workoutType} — suggested ${current.generatedAt.slice(0, 10)} → STILL OPEN (${syncState})`);
  }
  history.forEach(s => lines.push(line(s)));

  if (lines.length === 0) return '';
  return `PREVIOUS SUGGESTIONS (most recent first — this is the athlete's compliance history in free mode):\n${lines.join('\n')}\n\n`;
};

/**
 * The free-mode counterpart of PLAN_SYSTEM_INSTRUCTION: same coaching voice, same workout
 * vocabulary, same scoring scale — a different job (one session, no calendar) and a
 * different schema. Static for the same reason: adherence and a cacheable prefix.
 */
const FREE_SYSTEM_INSTRUCTION = renderPrompt('free/system', {
  ACTIVITY_DATA_NOTES,
  COACH_VIEW,
  GOAL_PHASES,
  CHECKIN_NOTES: buildCheckinNotes(true),
  WORKOUT_TYPE_GUIDELINES,
  CALIBRATION_GUIDELINES,
  SCORING_RUBRIC,
});

const buildFreePrompt = (
  history: FreeSuggestion[],
  current: FreeSuggestion | null,
  pauseContext: PauseContext | undefined,
  activityDays: number,
  coachViewBlock = NO_COACH_VIEW_BLOCK
): string => {
  const today     = localDate();
  const dayOfWeek = new Date().toLocaleDateString('en-GB', { weekday: 'long', timeZone: USER_TZ });

  const recentActivities = buildRecentActivities(activityDays);
  const profile          = getStoredProfile();
  const analysis         = getStoredAnalysis();

  const { prefLine, goalsBlock } = buildPreferenceLines(true);
  const pauseBlock   = buildPauseBlock(pauseContext, today);
  const historyBlock = buildFreeHistoryBlock(history, current);

  return renderPrompt('free/athlete', {
    TODAY:              today,
    DAY_OF_WEEK:        dayOfWeek,
    PREFERRED_DAYS:     prefLine,
    GOALS_BLOCK:        goalsBlock,
    GOAL_EVENT:         goalEventBlock(getGoalStatus(today)),
    PAUSE_BLOCK:        pauseBlock,
    SUGGESTION_HISTORY: historyBlock,
    ...buildAthleteDataVars(profile, analysis, recentActivities, activityDays, true),
    COACH_VIEW_DATA:    coachViewBlock,
  });
};

/**
 * Free mode's counterpart to planGenerationInFlight. Two concurrent runs would each insert a
 * row and each retire the other's as superseded, burning two Gemini calls to end up with one
 * suggestion and a confusing history.
 */
let freeGenerationInFlight: Promise<FreeSuggestion | null> | null = null;

/**
 * Generate the next free-mode suggestion and store it.
 * Applies any AI execution scores to past suggestions first, then inserts the new one
 * (which retires the previous current suggestion — see insertFreeSuggestion).
 * Always returns what was actually saved.
 */
/**
 * @param athleteRequested true when the athlete asked for a different suggestion (refresh),
 *   false for an automatic regeneration. Decides how the outgoing suggestion is recorded,
 *   and therefore whether the AI reads it as a rejection.
 *
 * The rejection is tied to the suggestion the athlete saw when they asked, not to "whatever is
 * current when a run lands". A refresh during an automatic run used to queue a follow-up with
 * the flag: the automatic run retired the rejected suggestion as 'expired', and the follow-up
 * then marked the automatic run's result, never seen, as 'superseded'.
 */
const rejectedSuggestionIds = new Set<number>();
let freeFollowUp: { pauseContext?: PauseContext } | null = null;
let freeFollowUpPromise: Promise<FreeSuggestion | null> | null = null;

/** Same single-flight + follow-up rule as generateRecommendation(); see GenerateOptions. */
export const generateFreeSuggestion = (pauseContext?: PauseContext, athleteRequested = false, opts: GenerateOptions = {}): Promise<FreeSuggestion | null> => {
  if (athleteRequested) {
    const seen = getCurrentFreeSuggestion();
    if (seen) rejectedSuggestionIds.add(seen.id);
  }
  if (freeGenerationInFlight) {
    if (!opts.afterChange) {
      logger.info('[Gemini] Free suggestion generation already in flight — joining it instead of starting a second');
      return freeGenerationInFlight;
    }
    freeFollowUp = {
      pauseContext: pauseContext ?? freeFollowUp?.pauseContext,
    };
    if (!freeFollowUpPromise) {
      logger.info('[Gemini] Free suggestion generation in flight but something just changed — queuing one follow-up run');
      freeFollowUpPromise = freeGenerationInFlight.catch(() => undefined).then(() => {
        const args = freeFollowUp;
        freeFollowUp = null;
        freeFollowUpPromise = null;
        // Dropped by cancelGeneration(): rejected, see the plan's follow-up.
        if (!args) throw new GenerationCancelledError();
        return generateFreeSuggestion(args.pauseContext);
      });
    }
    return freeFollowUpPromise;
  }
  pauseContext ??= freeCarry;
  freeCarry = undefined;
  runningFreePause = pauseContext;
  freeGenerationInFlight = _generateFree(pauseContext)
    .finally(() => { freeGenerationInFlight = null; runningFreePause = undefined; });
  return freeGenerationInFlight;
};

const _generateFree = async (pauseContext?: PauseContext): Promise<FreeSuggestion | null> => {
  const key = getGeminiKey();
  if (!key) throw new Error('GEMINI_KEY_NOT_CONFIGURED');
  const abort = new AbortController();
  generationAborts.free = abort;
  try {
    // Same shrinking-window retry as the plan: a single workout rarely truncates, but the
    // activity JSON is the same size and a small-output model can still run out of room.
    const ACTIVITY_WINDOWS = [21, 14, 10];
    const models = getModelChain();

    for (const activityDays of ACTIVITY_WINDOWS) {
      const result = await _attemptFreeGeneration(pauseContext, activityDays, models, activityDays === ACTIVITY_WINDOWS[0], abort.signal);
      if (result.truncated) {
        logger.warn(`[Gemini] Free suggestion truncated (MAX_TOKENS) with ${activityDays}-day window — retrying with fewer activities`);
        continue;
      }
      return result.value;
    }
    throw new Error('[Gemini] Free suggestion truncated even with minimal activity window (10 days). Try a model with higher output limits.');
  } finally {
    if (generationAborts.free === abort) generationAborts.free = null;
  }
};

const _attemptFreeGeneration = async (
  pauseContext: PauseContext | undefined,
  activityDays: number,
  models: string[],
  withCoachView = true,
  signal?: AbortSignal
): Promise<{ truncated: true } | { truncated: false; value: FreeSuggestion | null }> => {
  const key     = getGeminiKey()!;
  const current = getCurrentFreeSuggestion();
  const history = getFreeSuggestionHistory(FREE_HISTORY_DEPTH, true);
  const coachView = coachViewContext(withCoachView);
  const prompt  = buildFreePrompt(history, current, pauseContext, activityDays, coachView.block);
  // As in the plan: whether this prompt lacks the latest rides, as it stood when it was built.
  const stale = garminStaleness();

  logger.info('\n' + '═'.repeat(72));
  logger.info('[Gemini] ── FREE SUGGESTION PROMPT SENT ────────────────────────────');
  logger.info('─'.repeat(72));
  logger.info(prompt);
  logger.info('─'.repeat(72) + '\n');

  logger.info(`[Gemini] Model: ${models.join(' → ')} (free training mode) | system instruction: ${FREE_SYSTEM_INSTRUCTION.length} chars (static, not repeated here)`);

  const { response, model: answeredBy } = await callGeminiWithFallback('Free suggestion', models, key, model => ({
    systemInstruction: { parts: [{ text: FREE_SYSTEM_INSTRUCTION }] },
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      // Plan stability is an explicit goal of the prompt; 0.4 sampled against it.
      temperature: 0.2,
      maxOutputTokens: 16384,
      thinkingConfig: thinkingConfigFor(model)
    }
  }), true, FALLBACK_AFTER_MS, signal);

  const candidate    = response.data?.candidates?.[0];
  const parts: any[] = candidate?.content?.parts || [];
  const rawText: string = parts.map((p: any) => p.text ?? '').join('');
  const finishReason = candidate?.finishReason ?? 'unknown';

  logger.info('[Gemini] ── FREE SUGGESTION RAW RESPONSE ────────────────────────────');
  logger.info(`[Gemini] finishReason: ${finishReason} | length: ${rawText.length} chars | activityDays: ${activityDays}`);
  logger.info('─'.repeat(72));
  logger.info(rawText ?? '(empty)');
  logger.info('─'.repeat(72) + '\n');

  // Truncation first, as in the plan path: thinking can use up the budget before a single
  // character of the answer, and a smaller window is exactly what fixes that.
  if (finishReason === 'MAX_TOKENS') return { truncated: true };
  if (!rawText) throw new Error('Empty response from Gemini API');

  let parsed: any;
  try {
    parsed = JSON.parse(rawText);
  } catch (e) {
    throw new Error(`Gemini returned invalid JSON (${rawText.length} chars, finishReason: ${finishReason}):\n${rawText}`);
  }

  // Rest is deliberately absent: free mode has no day to rest on, and a Rest suggestion
  // can never be synced, ridden or scored. Recovery advice belongs in coachNote instead.
  const s = parsed?.suggestion;
  const freeType = normalizeWorkoutType(s?.type);
  if (!freeType || freeType === 'Rest') {
    throw new Error(`Invalid suggestion.type: ${s?.type}${freeType === 'Rest' ? ' — free mode has no Rest; recovery goes in coachNote' : ''}`);
  }
  s.type = freeType;

  // ── Apply execution scores to past suggestions ────────────────────────────
  // Only ids genuinely awaiting a score are accepted — this ignores a model that
  // re-scores an already-scored suggestion or invents an id, and setFreeSuggestionScore
  // is itself a no-op on rows that already carry a score.
  const scorable = new Set(getUnscoredFreeSuggestions(FREE_HISTORY_DEPTH).map(x => x.id));
  if (Array.isArray(parsed.executionScores)) {
    for (const e of parsed.executionScores) {
      const id = Number(e?.suggestionId);
      if (!scorable.has(id) || typeof e?.score !== 'number') continue;
      setFreeSuggestionScore(id, Math.round(e.score), typeof e.note === 'string' ? e.note : null);
      logger.info(`[Gemini] Free suggestion ${id} scored ${Math.round(e.score)}/100`);
    }
  }

  // Same check as plan mode: no dead blocks, valid zones/types, recomputed totalMinutes.
  const structure = sanitizeStructure(s.structure, s.type);

  if (!structure) {
    throw new Error(`Suggestion type ${s.type} came back without a usable workout structure`);
  }

  const newId = insertFreeSuggestion({
    workoutType:    s.type,
    reason:         typeof s.reason === 'string' ? s.reason : '',
    priority:       ['high', 'medium', 'low'].includes(s.priority) ? s.priority : 'medium',
    coachNote:      typeof s.coachNote === 'string' ? s.coachNote : null,
    structure,
    loadAssessment: parsed.loadAssessment ?? null,
    aiFallback: aiFallbackOf(answeredBy, failuresOf(models)),
    garminStale: stale
  }, [...rejectedSuggestionIds]);
  rejectedSuggestionIds.clear();
  storeCoachView(parsed.coachView, coachView.ctx, answeredBy);

  logger.info('[Gemini] ── FREE SUGGESTION PARSED ──────────────────────────────────');
  logger.info(`  Suggestion #${newId}: ${s.type} (priority: ${s.priority})`);
  logger.info(`  Reason:    ${s.reason}`);
  logger.info(`  CoachNote: ${s.coachNote ?? '(none)'}`);
  logger.info(`  Duration:  ${structure ? `${structure.totalMinutes} min, ${structure.steps.length} steps` : 'rest day — no structure'}`);
  logger.info(`  Fatigue:   ${parsed.loadAssessment?.fatigue ?? '?'}  |  Trend: ${parsed.loadAssessment?.weeklyLoadTrend ?? '?'}`);
  logger.info('═'.repeat(72) + '\n');

  return { truncated: false, value: getCurrentFreeSuggestion() };
};
