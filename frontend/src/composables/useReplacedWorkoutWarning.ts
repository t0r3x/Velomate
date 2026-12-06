import { useToast } from '@/composables/useToast'
import type { ReplacedSyncedWorkout } from '@/types'

/**
 * Athlete input (a check-in, a ride rating) can replace a free-mode suggestion that was already on
 * the watch. The Garmin workout stays on their calendar and only they can remove it, so saying
 * nothing would quietly orphan it. One wording for every place that can cause it.
 */
export function useReplacedWorkoutWarning() {
  const { show } = useToast()
  return function warnReplaced(replaced: ReplacedSyncedWorkout | null | undefined) {
    if (!replaced) return
    const when = new Date(replaced.date + 'T12:00:00')
      .toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })
    show('warn', 'Synced workout replaced',
      `Your ${replaced.type} workout scheduled for ${when} is still on your Garmin calendar. Remove it there if you are not going to ride it.`)
  }
}
