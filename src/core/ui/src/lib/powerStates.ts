import type { Tier } from '../api';

export type PowerState = 'awake' | 'lowpower' | 'asleep' | 'unsupported' | 'nodata';

// 24 hours at 6-minute resolution.
export const SEGMENTS = 240;
export const WINDOW_SECONDS = 24 * 3600;

export interface PaletteEntry {
	color: string;
	label: string;
	order: number;
}

export interface Palette {
	label: string;
	awake: PaletteEntry;
	lowpower: PaletteEntry;
	asleep: PaletteEntry;
	unsupported: PaletteEntry;
	nodata: PaletteEntry;
}

export const PALETTES: Record<string, Palette> = {
	cyan: {
		label: 'Cyan + Desaturated',
		awake: { color: '#7CE7FF', label: 'Awake', order: 3 },
		lowpower: { color: '#5C7A9A', label: 'Low Power', order: 2 },
		asleep: { color: '#2E3D5C', label: 'Asleep', order: 1 },
		unsupported: { color: '#6B6F78', label: 'Not supported', order: 0 },
		nodata: { color: '#151E30', label: 'No Data', order: 0 },
	},
	teal: {
		label: 'Teal Spectrum',
		awake: { color: '#5EEAC8', label: 'Awake', order: 3 },
		lowpower: { color: '#3A8E7A', label: 'Low Power', order: 2 },
		asleep: { color: '#1E3D38', label: 'Asleep', order: 1 },
		unsupported: { color: '#6B6F78', label: 'Not supported', order: 0 },
		nodata: { color: '#111E1C', label: 'No Data', order: 0 },
	},
};

export const DEFAULT_PALETTE_KEY = 'cyan';

// Legend / priority order, highest activity first.
export const POWER_STATE_KEYS: PowerState[] = ['awake', 'lowpower', 'asleep', 'unsupported', 'nodata'];

export function tierToPowerState(tier: Tier | null | undefined): PowerState {
	switch (tier) {
		case 'spinning':
			return 'awake';
		case 'low_power':
			return 'lowpower';
		case 'sleep':
			return 'asleep';
		// A non-ATA drive (#356): a neutral grey, never a power level.
		case 'unsupported':
			return 'unsupported';
		default:
			return 'nodata';
	}
}
