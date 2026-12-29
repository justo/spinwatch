// Per-device power-state tracking. Raw states are the probe's CHECK POWER MODE
// decode, named as smartctl 7.5 names them (#407); "ACTIVE or IDLE" folds to
// ACTIVE. Unknown CHECK POWER MODE bytes retain their hex.

import {
	isUnreadable,
	isUnsupported,
	normalizeRawPowerState,
	defaultPowerTier,
	type RawPowerState,
} from '@spinwatch/shared';

export type Transition = {
	device: string;
	from: RawPowerState | ''; // '' on the very first observation
	to: RawPowerState;
	at: Date;
};

export const normalizePowerMode = normalizeRawPowerState;

// isSleep reports whether a normalised state means the drive is fully spun down.
export function isSleep(state: string): boolean {
	const upper = state.toUpperCase();
	return defaultPowerTier(upper) === 'sleep';
}

// hasNoReading reports a state that says nothing about whether the drive is
// spinning, so it can neither end a sleep (a wake) nor count as awake (#204, #356).
// UNKNOWN is output we could not interpret, which hdddb tiers unreadable (#396).
// Takes raw or normalised strings: followedWake hands it the probe's own text.
export function hasNoReading(state: string): boolean {
	const s = normalizePowerMode(state);
	return isUnreadable(s) || isUnsupported(s) || s.startsWith('UNKNOWN');
}

// StateTracker does not poll itself — callers feed it observations from /drives
// and consume the Transitions it returns.
export class StateTracker {
	private readonly lastState = new Map<string, RawPowerState>();
	// First non-empty serial seen for each device this session — the fingerprint
	// of the physical drive behind a /dev/sdX path. See swappedSerial.
	private readonly firstSerial = new Map<string, string>();
	private readonly lastDisk = new Map<string, number>();

	// Returns a Transition when the canonicalised state differs from the previous
	// one, otherwise null. A device's first observation transitions from ''.
	observe(device: string, rawState: string, at: Date): Transition | null {
		const state = normalizePowerMode(rawState);
		const previous = this.lastState.get(device);
		if (state === previous) return null;
		this.lastState.set(device, state);
		return { device, from: previous ?? '', to: state, at };
	}

	// A device that now names another disk makes its next reading that disk's first.
	// The serial baseline stays, so smartctl can still report the swap.
	changedDisk(device: string, diskId: number): boolean {
		const previous = this.lastDisk.get(device);
		this.lastDisk.set(device, diskId);
		if (previous === undefined || previous === diskId) return false;
		this.lastState.delete(device);
		return true;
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
		this.lastDisk.delete(device);
	}

	knownDevices(): string[] {
		return Array.from(this.lastState.keys());
	}
}
