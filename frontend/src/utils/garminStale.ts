import type { GarminStale } from '@/types'

/** "This plan was made without rides after Tue 3 Dec, 14:20: Garmin did not answer." */
export function garminStaleText(stale: GarminStale | null | undefined, what: string): string | null {
  if (!stale) return null
  if (!stale.lastSync) return `${what} was made while Garmin could not be reached, so it may be missing your latest rides.`
  const when = new Date(stale.lastSync).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  return `${what} was made while Garmin could not be reached, so rides after ${when} are not in it yet.`
}
