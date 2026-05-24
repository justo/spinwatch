export type Tier = 'spinning' | 'low_power' | 'sleep'

export type Disk = {
  id: number
  device: string
  label: string | null
  pool: string | null
  model: string | null
  serial: string | null
  spec_id: string | null
  current_raw_state: string | null   // e.g. "IDLE_B", "STANDBY_Z"
  current_tier: Tier | null          // "spinning" | "low_power" | "sleep"
  last_state_change: number | null
  wake_count_today: number
  wake_count_7d: number
}

export type DiskState = {
  id: number
  disk_id: number
  raw_state: string
  tier: Tier
  recorded_at: number
}

// Wake event with the primary attribution inlined (highest-confidence waker).
export type WakeEvent = {
  id: number
  disk_id: number
  device: string
  label: string | null
  pool: string | null
  woken_at: number
  waker_pid: number | null
  waker_process: string | null
  container_id: string | null
  container_name: string | null
  attribution_confidence: 'high' | 'medium' | 'low' | 'unknown' | null
}

export type WakeAttribution = {
  id: number
  process_name: string
  pid: number | null
  container_id: string | null
  container_name: string | null
  pool: string | null
  write_count: number
  first_write_at: number
  last_write_at: number
  confidence: 'high' | 'medium' | 'low' | 'unknown'
}

// Liveness state for the in-process poll loop (web → probe pipeline).
// The shape predates the daemon→web merge and is still served at /api/daemon.
export type DaemonStatus = {
  online: boolean
  last_seen_at: number | null
  seconds_ago: number | null
  // undefined = poll loop hasn't reported yet; null = fatrace disabled; string[] = enabled
  fatrace_paths: string[] | null | undefined
}

export type Stats = {
  drives_spinning: number
  drives_low_power: number
  drives_sleeping: number
  wakes_today: number
  wakes_7d: number
  wakes_30d: number
  top_waker_7d: { container_name: string; wake_count: number } | null
}

export type ProbeLog = {
  time: number
  level: string  // "DEBUG" | "INFO" | "WARN" | "ERROR"
  msg: string
  attrs?: Record<string, unknown>
}

export type LogsPage = {
  entries: ProbeLog[]
  has_more: boolean
}

export type SystemInfo = {
  hostname: string
  os_version: string | null
  app_version: string
  app_commit: string
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init)
  if (!res.ok) throw new Error(`${init?.method ?? 'GET'} ${path}: ${res.status}`)
  return res.json()
}

export const api = {
  getDisks: () => request<Disk[]>('/api/disks'),
  getDisk: (id: number) => request<Disk>(`/api/disks/${id}`),
  getDiskStates: (id: number, params?: { from?: number; to?: number; limit?: number }) => {
    const q = new URLSearchParams(params as Record<string, string>).toString()
    return request<DiskState[]>(`/api/disks/${id}/states${q ? '?' + q : ''}`)
  },
  getEvents: (params?: { disk_id?: number; limit?: number }) => {
    const q = new URLSearchParams(params as Record<string, string>).toString()
    return request<WakeEvent[]>(`/api/events${q ? '?' + q : ''}`)
  },
  getEventAttributions: (id: number) => request<WakeAttribution[]>(`/api/events/${id}/attributions`),
  getStats: () => request<Stats>('/api/stats'),
  getDaemonStatus: () => request<DaemonStatus>('/api/daemon'),
  getConfig: () => request<Record<string, string>>('/api/config'),
  patchConfig: (patch: Record<string, string>) =>
    request<{ ok: boolean }>('/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  patchDevice: (id: number, patch: { label?: string }) =>
    request<{ ok: boolean }>(`/api/config/devices/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  sleepDrive: (diskId: number) =>
    request<{ ok: boolean }>(`/api/control/sleep/${diskId}`, { method: 'POST' }),
  getSystemInfo: () => request<SystemInfo>('/api/system'),
  getLogs: (params?: { limit?: number; before?: number; level?: string }) => {
    const q = new URLSearchParams()
    if (params?.limit !== undefined) q.set('limit', String(params.limit))
    if (params?.before !== undefined) q.set('before', String(params.before))
    if (params?.level) q.set('level', params.level)
    const qs = q.toString()
    return request<LogsPage>(`/api/probe/logs${qs ? '?' + qs : ''}`)
  },
}
