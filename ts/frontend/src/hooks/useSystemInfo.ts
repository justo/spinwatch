import { useEffect, useState } from 'react'
import { api } from '../api'
import type { SystemInfo } from '../api'

export function useSystemInfo(): SystemInfo | null {
  const [info, setInfo] = useState<SystemInfo | null>(null)
  useEffect(() => {
    api
      .getSystemInfo()
      .then(setInfo)
      .catch(() => {})
  }, [])
  return info
}
