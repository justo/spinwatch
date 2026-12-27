import type { PowerMgmt, ProfileState } from '@spinwatch/shared';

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

export const ASSUMED_TITLE = 'No data for this model. Showing the ATA default.';

export const isAssumed = (s: ProfileState): boolean => s.source === 'fallback' || s.source === 'base';
