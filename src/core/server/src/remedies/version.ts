import { type VersionGate, releaseOf } from '@spinwatch/shared';
import type { VersionTarget } from './types';

// The earliest release a remedy names, as written there ("25.10").
export function firstTarget(targets: VersionTarget[]): string | null {
	const known = targets.filter(t => releaseOf(t.release) !== null);
	known.sort((a, b) => releaseOf(a.release)!.localeCompare(releaseOf(b.release)!));
	return known[0]?.release ?? null;
}

// Deliberately loose: a remedy is offered from its earliest target onward, so a
// new TrueNAS release does not switch it off. Below that release the behaviour it
// stops does not exist. Releases it was never checked on get a note (verifiedOn).
export function versionGate(targets: VersionTarget[], version: string | null | undefined): VersionGate {
	const release = releaseOf(version);
	if (release === null) return 'unknown';
	const first = releaseOf(firstTarget(targets));
	return first !== null && release >= first ? 'targeted' : 'untargeted';
}

// Whether the remedy was checked on this release train, rather than only offered there.
export function verifiedOn(targets: VersionTarget[], version: string | null | undefined): boolean {
	const release = releaseOf(version);
	return release !== null && targets.some(t => releaseOf(t.release) === release);
}
