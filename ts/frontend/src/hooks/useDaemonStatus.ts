import { useEffect, useState } from 'react'
import { api } from '../api'
import type { DaemonStatus } from '../api'

export function useDaemonStatus(pollMs = 30_000): DaemonStatus | null {
  const [status, setStatus] = useState<DaemonStatus | null>(null)

  useEffect(() => {
    let active = true
    const check = () =>
      api
        .getDaemonStatus()
        .then((s) => {
          if (active) setStatus(s)
        })
        .catch(() => {
          if (active) setStatus(null)
        })
    check()
    const id = setInterval(check, pollMs)
    return () => {
      active = false
      clearInterval(id)
    }
  }, [pollMs])

  return status
}
