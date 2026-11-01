// Per-device power-state tracking.
//
// Raw state strings come from `smartctl -j -n standby -i`:
//   smartctl >= 7.5: "ACTIVE or IDLE" | "IDLE" | "IDLE_A" | "IDLE_B" | "IDLE_C"
//                    | "STANDBY_Y" | "STANDBY_Z" | "STANDBY" | "SLEEP"
//   smartctl <  7.5: "ACTIVE" | "STANDBY"
// Anything unrecognised normalises to "UNKNOWN".

import { isUnreadable, isUnsupported, type RawPowerState } from '@spinwatch/shared';

export type Transition = {
	device: string;
	from: RawPowerState | ''; // '' on the very first observation
	to: RawPowerState;
	at: Date;
};

const KNOWN_STATES = new Set<string>([
	'ACTIVE',
	'IDLE',
	'IDLE_A',
	'IDLE_B',
	'IDLE_C',
	'STANDBY',
	'STANDBY_Y',
	'STANDBY_Z',
	'SLEEP',
	'UNREADABLE',
	'UNSUPPORTED',
	'UNKNOWN',
]);

export function normalizePowerMode(raw: string): RawPowerState {
	const upper = raw.trim().toUpperCase();
	if (upper === 'ACTIVE OR IDLE') return 'ACTIVE'; // legacy ACS-2 spelling
	if (KNOWN_STATES.has(upper)) return upper as RawPowerState;
	return 'UNKNOWN';
}

// isSleep reports whether a normalised state means the drive is fully spun down.
export function isSleep(state: string): boolean {
	const upper = state.toUpperCase();
	return upper.startsWith('STANDBY') || upper === 'SLEEP';
}

// hasNoReading reports a state that says nothing about whether the drive is
// spinning, so it can neither end a sleep (a wake) nor count as awake (#204, #356).
// UNKNOWN is output we could not interpret, which hdddb tiers unreadable (#396).
// Takes raw or normalised strings: followedWake hands it the probe's own text.
export function hasNoReading(state: string): boolean {
	const s = normalizePowerMode(state);
	return isUnreadable(s) || isUnsupported(s) || s === 'UNKNOWN';
}

// StateTracker does not poll itself — callers feed it observations from /drives
// and consume the Transitions it returns.
export class StateTracker {
	private readonly lastState = new Map<string, RawPowerState>();
	// First non-empty serial seen for each device this session — the fingerprint
	// of the physical drive behind a /dev/sdX path. See swappedSerial.
	private readonly firstSerial = new Map<string, string>();

	// Returns a Transition when the canonicalised state differs from the previous
	// one, otherwise null. A device's first observation transitions from ''.
	observe(device: string, rawState: string, at: Date): Transition | null {
		const state = normalizePowerMode(rawState);
		const previous = this.lastState.get(device);
		if (state === previous) return null;
		this.lastState.set(device, state);
		return { device, from: previous ?? '', to: state, at };
	}

	// swappedSerial reports whether the physical drive behind a device path
	// changed *during this session* — i.e. one was hot-swapped into a live
	// /dev/sdX path. Returning true does not update the baseline, so the
	// condition latches until the device is forgotten.
	//
	// Empty serials never establish or trip the baseline: a sleeping drive
	// answers smartctl with no identity, and a path reassignment across a restart
	// is captured fresh as the new baseline rather than flagged, since this
	// tracker lives only as long as one poll loop.
	swappedSerial(device: string, serial: string): boolean {
		if (!serial) return false;
		const baseline = this.firstSerial.get(device);
		if (baseline === undefined) {
			this.firstSerial.set(device, serial);
			return false;
		}
		return baseline !== serial;
	}

	// forget is called when a device disappears from /drives, so entries do not
	// leak across pool reshuffles.
	forget(device: string): void {
		this.lastState.delete(device);
		this.firstSerial.delete(device);
	}

	knownDevices(): string[] {
		return Array.from(this.lastState.keys());
	}
}
