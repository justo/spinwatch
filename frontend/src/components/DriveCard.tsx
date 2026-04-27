import type { Disk, Tier } from '../api'

type Props = { disk: Disk }

const TIER_LABEL: Record<Tier, string> = {
  spinning:  'Spinning',
  low_power: 'Low Power',
  sleep:     'Asleep',
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`
}

export function DriveCard({ disk }: Props) {
  const tier = disk.current_tier ?? 'sleep'
  const sinceSeconds = disk.last_state_change
    ? Math.floor(Date.now() / 1000) - disk.last_state_change
    : null

  return (
    <div data-testid="drive-card">
      <div>
        <span>{disk.label ?? disk.device}</span>
        <span
          data-testid="tier-badge"
          data-tier={tier}
        >
          {TIER_LABEL[tier]}
        </span>
      </div>
      <div>
        {disk.pool && <span>{disk.pool}</span>}
        {disk.current_raw_state && (
          <span data-testid="raw-state" title="Raw power state reported by drive">
            {disk.current_raw_state}
          </span>
        )}
        {sinceSeconds !== null && (
          <span data-testid="time-in-state">{formatDuration(sinceSeconds)}</span>
        )}
      </div>
      <div>
        <span data-testid="wake-count">{disk.wake_count_today} wakes today</span>
      </div>
    </div>
  )
}
