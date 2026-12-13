import { type VersionGate, releaseOf } from '@spinwatch/shared';
import type { VersionTarget } from './types';

export function versionGate(targets: VersionTarget[], version: string | null | undefined): VersionGate {
	const release = releaseOf(version);
	if (release === null) return 'unknown';
	return targets.some(t => releaseOf(t.release) === release) ? 'targeted' : 'untargeted';
}
