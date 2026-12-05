import type { AiFailReason, AiFallback } from '@/types'

/** The settings form's names for its two presets; any other model is shown by its ID. */
const MODEL_LABELS: Record<string, string> = {
  'gemini-4-hydrogen': 'Accurate',
  'gemini-3.5-flash-lite': 'Super fast',
}
export const modelLabel = (id: string | null | undefined): string => (id ? MODEL_LABELS[id] ?? id : '')

/** `used: 'none'`: no model answered and code did the AI's part (route planner only). */
export const noAiAnswered = (f: AiFallback): boolean => f.used === 'none'

const REASONS: Record<AiFailReason, string> = {
  quota: 'was out of quota',
  busy: 'was overloaded',
  timeout: 'did not answer in time',
  refused: 'refused the request',
  unreachable: 'could not be reached',
  'cut-off': 'gave an answer that was cut off',
  empty: 'gave an empty answer',
  unreadable: 'gave an answer that could not be read',
  unusable: 'picked no highlights that could be used',
}

/** "Accurate did not answer in time, then Super fast gave an answer that could not be read". */
function whatHappened(f: AiFallback): string | null {
  const steps = (f.failed ?? []).map(x => `${x.model ? modelLabel(x.model) : 'The AI'} ${REASONS[x.reason] ?? 'failed'}`)
  return steps.length ? steps.join(', then ') : null
}

/**
 * The sentence a fallback warning shows: what came from which model, and what happened before.
 * `what` names the result, as the subject: "This plan", "The choice of highlights for this route".
 * Results stored before the attempts were recorded get the general reason.
 */
export function fallbackText(f: AiFallback, what: string): string {
  const happened = whatHappened(f)
  if (noAiAnswered(f)) {
    return `The AI gave no usable answer, so the planner picked the highlights itself${happened ? `: ${happened}.` : '.'}`
  }
  return `${what} came from the fallback model, ${modelLabel(f.used)}: ${happened ?? `${modelLabel(f.wanted)} was busy, out of quota or too slow`}.`
}
