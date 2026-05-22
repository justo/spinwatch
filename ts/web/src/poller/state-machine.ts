// Per-device power-state tracking. Mirrors the Go daemon's poller package:
//
//   - normalizePowerMode canonicalises smartctl power_mode.name strings.
//   - isSleep reports whether a state means the drive is spun down.
//   - StateTracker remembers each device's last seen state and emits a
//     Transition the first time it sees a new state for that device.
//
// Raw state strings come from `smartctl -j -n standby -i`:
//   smctl >= 7.5: "ACTIVE or IDLE" | "IDLE" | "IDLE_A" | "IDLE_B" | "IDLE_C"
//                 | "STANDBY_Y" | "STANDBY_Z" | "STANDBY" | "SLEEP"
//   smctl <  7.5: "ACTIVE" | "STANDBY"
//   unrecognised strings are mapped to "UNKNOWN"

import type { RawPowerState } from '@spinwatch/shared'

export type Transition = {
  device: string
  from: RawPowerState | ''  // '' on the very first observation
  to: RawPowerState
  at: Date
}

const KNOWN_STATES = new Set<string>([
  'ACTIVE', 'IDLE', 'IDLE_A', 'IDLE_B', 'IDLE_C',
  'STANDBY', 'STANDBY_Y', 'STANDBY_Z', 'SLEEP', 'UNKNOWN',
])

// normalizePowerMode maps a raw smartctl power_mode.name string to a
// canonical RawPowerState. "ACTIVE or IDLE" (legacy ACS-2) becomes "ACTIVE";
// any unrecognised string becomes "UNKNOWN".
export function normalizePowerMode(raw: string): RawPowerState {
  const upper = raw.trim().toUpperCase()
  if (upper === 'ACTIVE OR IDLE') return 'ACTIVE'
  if (KNOWN_STATES.has(upper)) return upper as RawPowerState
  return 'UNKNOWN'
}

// isSleep reports whether a (raw, post-normalisation) state indicates the
// drive is fully spun down. Matches the daemon's isSleep behaviour:
// any STANDBY* or SLEEP state qualifies.
export function isSleep(state: string): boolean {
  const up = state.toUpperCase()
  return up.startsWith('STANDBY') || up === 'SLEEP'
}

// StateTracker tracks the last observed state per device. It does not poll
// itself — callers feed it observations from /drives and consume Transitions.
export class StateTracker {
  private readonly last = new Map<string, RawPowerState>()

  // observe records a new sample for the given device. Returns a Transition
  // when the canonicalised state differs from the previous one, otherwise null.
  // The first observation for a device is a transition from '' to the state.
  observe(device: string, rawState: string, at: Date): Transition | null {
    const state = normalizePowerMode(rawState)
    const prev  = this.last.get(device)
    if (state === prev) return null
    this.last.set(device, state)
    return { device, from: prev ?? '', to: state, at }
  }

  // forget drops a device from the tracker. Used when a device disappears
  // from /drives so we don't leak entries across pool reshuffles.
  forget(device: string): void {
    this.last.delete(device)
  }

  // knownDevices returns the set of devices currently tracked. Used by the
  // poll loop to detect drives that vanished between ticks.
  knownDevices(): string[] {
    return Array.from(this.last.keys())
  }
}
