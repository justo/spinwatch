import { useState, useEffect } from 'react'

// A live "now" (epoch ms) that ticks on an interval so time-anchored UI — the
// timeline's now-marker, live windows, "asleep %" — advances instead of freezing
// at mount. Default cadence is 30s, fine-grained enough that the now-marker nudges
// itself along without spamming re-renders. All consumers passing the same interval
// share the same render cadence.
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(id)
  }, [intervalMs])
  return now
}
