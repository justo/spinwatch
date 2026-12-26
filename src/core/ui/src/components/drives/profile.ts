import type { DriveProfile, PowerMgmt, ProfileState } from '@spinwatch/shared';
import { powerPath } from './range';

export const DRIVE_DATABASE_ID = 'drive-database';

export const driveDatabasePath = (diskId: number): string => `${powerPath(diskId)}#${DRIVE_DATABASE_ID}`;

export const POWER_MGMT_LABEL: Record<PowerMgmt, string> = {
	epc: 'EPC',
	apm: 'APM',
	both: 'EPC + APM',
	unknown: 'unknown',
};

export const TIER_TEXT: Record<ProfileState['tier'], string> = {
	spinning: 'spinning',
	low_power: 'low power',
	sleep: 'asleep',
	unreadable: 'unreadable',
	unsupported: 'unsupported',
};

export const SOURCE_TEXT: Record<ProfileState['source'], string> = {
	researched: 'researched',
	base: 'unverified default',
	fallback: 'unverified default',
	probe: 'not a power level',
	unrecognised: 'unrecognised reading',
};

export const isDefault = (s: ProfileState): boolean => s.source === 'fallback' || s.source === 'base';

export function entryKind(p: DriveProfile): string {
	if (p.generic) return 'no match · generic fallback';
	if (p.researched) return 'model-specific entry';
	if (p.notes || p.variant || p.power_mgmt !== 'unknown') return 'partly researched · unverified power levels';
	return 'smartmontools entry · unverified defaults';
}

// The drive's unknown byte takes the place of the entry's UNKNOWN row.
export function profileStates(p: DriveProfile, reading: string | null): ProfileState[] {
	return p.states.map(s =>
		s.state === 'UNKNOWN' && reading?.startsWith('UNKNOWN 0x') ? { ...s, state: reading as ProfileState['state'] } : s,
	);
}
