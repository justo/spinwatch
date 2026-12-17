import type { VersionGate } from '@spinwatch/shared';
import type { Remedy } from './types';
import { firstTarget } from './version';

export const NEEDS_ADMIN_KEY = 'Needs a Full Admin TrueNAS API key, entered above.';

export function managedBlocker(
	r: Remedy,
	gate: VersionGate,
	nas: string | null,
	facts: { platformConfigured: boolean; platformAdmin: boolean; key: { configured: boolean } },
): string | null {
	if (!r.managedPlan) return 'SpinWatch cannot manage this one; follow the steps yourself.';
	if (gate === 'untargeted') return `Not offered on TrueNAS ${nas}: it targets ${firstTarget(r.targets)} and later.`;
	if (gate === 'unknown') return 'Needs the NAS’s TrueNAS release, which SpinWatch could not read.';
	if (!facts.platformConfigured) return 'Needs SpinWatch connected to TrueNAS (Settings › TrueNAS).';
	if (!facts.platformAdmin && !facts.key.configured) return NEEDS_ADMIN_KEY;
	return null;
}
