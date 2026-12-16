import { type VersionGate, remedyWriteRole } from '@spinwatch/shared';
import type { Remedy } from './types';
import { firstTarget } from './version';

export function pausedMessage(address: string): string {
	return address
		? `The write key is paused: it was entered for ${address}. Switch back, or enter it again.`
		: 'The write key is paused. Enter it again for this address.';
}

export function managedBlocker(
	r: Remedy,
	gate: VersionGate,
	nas: string | null,
	facts: { platformConfigured: boolean; key: { configured: boolean; paused_for?: string } },
): string | null {
	if (!r.managedPlan) return 'SpinWatch cannot manage this one; follow the steps yourself.';
	if (gate === 'untargeted') return `Not offered on TrueNAS ${nas}: it targets ${firstTarget(r.targets)} and later.`;
	if (gate === 'unknown') return 'Needs the NAS’s TrueNAS release, which SpinWatch could not read.';
	if (!facts.platformConfigured) return 'Needs SpinWatch connected to TrueNAS (Settings › TrueNAS).';
	if (!facts.key.configured) return `Needs a TrueNAS API key with the ${remedyWriteRole(nas)} role, entered above.`;
	if (facts.key.paused_for !== undefined) return pausedMessage(facts.key.paused_for);
	return null;
}
