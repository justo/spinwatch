import type { VersionGate } from '@spinwatch/shared';
import type { VersionTarget } from './types';

// The release train a version string belongs to: "25.10" from "25.10.7",
// "TrueNAS-SCALE-25.10.1" or "TS-25.10.7". Null for anything without one.
export function releaseOf(version: string | null | undefined): string | null {
	if (!version) return null;
	const m = /(?:^|[^\d.])(\d{2})\.(\d{1,2})(?:\.\d+)*(?:[-.][\w.]+)?$/.exec(version.trim());
	return m ? `${m[1]}.${m[2]!.padStart(2, '0')}` : null;
}

export function versionGate(targets: VersionTarget[], version: string | null | undefined): VersionGate {
	const release = releaseOf(version);
	if (release === null) return 'unknown';
	return targets.some(t => releaseOf(t.release) === release) ? 'targeted' : 'untargeted';
}
