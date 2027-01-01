// Per-device power-state tracking. Raw states are the probe's CHECK POWER MODE
// decode, named as smartctl 7.5 names them (#407); "ACTIVE or IDLE" folds to
// ACTIVE. Unknown CHECK POWER MODE bytes retain their hex.

import { normalizeRawPowerState, type RawPowerState } from '@spinwatch/shared';

export type Transition = {
	device: string;
	from: RawPowerState | ''; // '' on the very first observation
	to: RawPowerState;
	at: Date;
};

export const normalizePowerMode = normalizeRawPowerState;

// StateTracker does not poll itself — callers feed it observations from /drives
// and consume the Transitions it returns.
export class StateTracker {
	private readonly lastState = new Map<string, RawPowerState>();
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
	changedDisk(device: string, diskId: number): boolean {
		const previous = this.lastDisk.get(device);
		this.lastDisk.set(device, diskId);
		if (previous === undefined || previous === diskId) return false;
		this.lastState.delete(device);
		return true;
	}

	// forget is called when a device disappears from /drives, so entries do not
	// leak across pool reshuffles.
	forget(device: string): void {
		this.lastState.delete(device);
		this.lastDisk.delete(device);
	}

	knownDevices(): string[] {
		return Array.from(this.lastState.keys());
	}
}
