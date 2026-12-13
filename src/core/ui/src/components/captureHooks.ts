import { releaseOf } from '@spinwatch/shared';
import type { SystemInfo } from '../api/types';

// Hooks whose kernel function only exists from this TrueNAS release on.
export const HOOK_MIN_RELEASE = new Map([['mmap_write', '27.0']]);

function trueNasRelease(osVersion: string | null | undefined): string | null {
	const version = osVersion?.trim();
	if (!version || !/^(?:(?:TrueNAS(?:[ -]SCALE)?[ -]+|TS-))?\d{2}\./i.test(version)) return null;
	return releaseOf(version);
}

export function captureHostRelease(info: SystemInfo | undefined): string | null {
	return trueNasRelease(info?.os_version) ?? trueNasRelease(info?.truenas_version);
}

export function isUnsupportedHook(hook: string, osVersion: string | null | undefined): boolean {
	const release = trueNasRelease(osVersion);
	const minimum = releaseOf(HOOK_MIN_RELEASE.get(hook));
	return release !== null && minimum !== null && release < minimum;
}
