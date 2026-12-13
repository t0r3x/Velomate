/**
 * Lets a store stop its own polls at once when the athlete cancels an update: cancel() bumps
 * the epoch every poll compares against and ends every nap() in progress, so a poll does not
 * sit out its 4 s wait before it notices.
 */
export function createPollCanceller() {
  let epoch = 0
  const wakers = new Set<() => void>()
  return {
    get epoch() { return epoch },
    nap(ms: number): Promise<void> {
      return new Promise(resolve => {
        const wake = () => { clearTimeout(timer); wakers.delete(wake); resolve() }
        const timer = setTimeout(wake, ms)
        wakers.add(wake)
      })
    },
    cancel() {
      epoch++
      for (const wake of [...wakers]) wake()
    }
  }
}
