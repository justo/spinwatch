import type { DriveProfile, PowerMgmt, ProfileState } from '@spinwatch/shared';

export const modelAnchor = (model: string | null): string =>
	model ? `model-${model.toLowerCase().replace(/[^a-z0-9]+/g, '-')}` : 'no-model';

export const modelPath = (model: string | null): string => `/models#${modelAnchor(model)}`;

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
	base: 'assumed',
	fallback: 'assumed',
	probe: 'not a power level',
	unrecognised: 'unrecognised reading',
};

export const ASSUMED_TITLE = 'The standard ATA meaning of this state. Not confirmed for this model.';

export const isAssumed = (s: ProfileState): boolean => s.source === 'fallback' || s.source === 'base';

export type Coverage = 'researched' | 'partial' | 'recognised' | 'missing';

export function coverage(p: DriveProfile): Coverage {
	if (p.generic) return 'missing';
	if (p.researched) return 'researched';
	return p.notes || p.variant || p.power_mgmt !== 'unknown' ? 'partial' : 'recognised';
}
