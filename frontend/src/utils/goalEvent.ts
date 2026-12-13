import type { GoalEvent } from '@/types'

/**
 * The goal event's training phase, as the coach is told it.
 *
 * MIRRORS backend/src/services/goal-event.ts (goalPhase, daysBetween): the card shows the athlete
 * the phase the prompt gives the model, so the two must agree. Change both together; the backend's
 * goal-event.test.ts runs both.
 */

export type GoalPhase = 'base' | 'build' | 'peak' | 'taper' | 'event' | 'recovery'

export const GOAL_NAME_MAX = 80
export const GOAL_RECOVERY_DAYS = 7

export const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(to + 'T12:00:00Z') - Date.parse(from + 'T12:00:00Z')) / 86_400_000)

export const goalPhase = (daysToGo: number): GoalPhase | null => {
  if (daysToGo < -GOAL_RECOVERY_DAYS) return null
  if (daysToGo < 0)   return 'recovery'
  if (daysToGo === 0) return 'event'
  if (daysToGo <= 10) return 'taper'
  if (daysToGo <= 21) return 'peak'
  if (daysToGo <= 84) return 'build'
  return 'base'
}

export const PHASE_LABELS: Record<GoalPhase, string> = {
  base:     'Base phase',
  build:    'Build phase',
  peak:     'Peak phase',
  taper:    'Taper',
  event:    'Event day',
  recovery: 'Recovery',
}

/** What each phase means, in the athlete's words (the "?" panel and the tooltip). */
export const PHASE_HINTS: Record<GoalPhase, string> = {
  base:     'More than 12 weeks out: building aerobic volume first.',
  build:    '3 to 12 weeks out: the event\'s demands come in.',
  peak:     '11 to 21 days out: the most event-specific work, with full recovery in between.',
  taper:    'The last 10 days: shorter rides with a little intensity, so you arrive fresh.',
  event:    'Today is the day. Enjoy it.',
  recovery: 'The week after: easy riding first.',
}

export interface GoalStatus extends GoalEvent {
  daysToGo: number
  phase: GoalPhase
}

export const goalStatus = (goal: GoalEvent | null | undefined, today: string): GoalStatus | null => {
  if (!goal) return null
  const daysToGo = daysBetween(today, goal.date)
  const phase = goalPhase(daysToGo)
  return phase ? { ...goal, daysToGo, phase } : null
}

/** "in 13 weeks", "in 9 days", "tomorrow", "today", "3 days ago". */
export const countdown = (daysToGo: number): string => {
  if (daysToGo === 0) return 'today'
  if (daysToGo === 1) return 'tomorrow'
  if (daysToGo < 0) return `${-daysToGo} day${daysToGo === -1 ? '' : 's'} ago`
  if (daysToGo < 14) return `in ${daysToGo} days`
  return `in ${Math.round(daysToGo / 7)} weeks`
}
