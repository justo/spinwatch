import type { StateCreator } from 'zustand';
import { PRESETS } from '../components/timeline/lib/timeWindow';
import { loadTracksFromStorage, type TrackConfig } from './timelineSlice';

export const STAT_CARD_IDS = [
	'live-power',
	'live-power-est',
	'saved-24h',
	'saved-24h-est',
	'asleep-24h',
	'wakes-24h',
	'asleep-now',
	'wakes-7d',
] as const;
export type StatCardId = (typeof STAT_CARD_IDS)[number];

const DEFAULT_ON: ReadonlySet<StatCardId> = new Set(['live-power', 'saved-24h', 'asleep-24h', 'wakes-24h']);

export type StatCardSetting = { id: StatCardId; on: boolean };

export type DashboardSettings = {
	cards: StatCardSetting[];
	tracks: TrackConfig;
	window: string;
	expandPools: boolean;
	hiddenPools: string[];
};

const STORAGE_KEY = 'spinwatch:dashboard';

const isCardId = (v: unknown): v is StatCardId => STAT_CARD_IDS.includes(v as StatCardId);

// Stored order wins; ids this build no longer knows are dropped, and cards added
// since the list was saved are appended with their defaults.
export function normalizeCards(stored: unknown): StatCardSetting[] {
	const out: StatCardSetting[] = [];
	const seen = new Set<StatCardId>();
	if (Array.isArray(stored)) {
		for (const c of stored) {
			if (!c || !isCardId(c.id) || seen.has(c.id)) continue;
			seen.add(c.id);
			out.push({ id: c.id, on: c.on === true });
		}
	}
	for (const id of STAT_CARD_IDS) if (!seen.has(id)) out.push({ id, on: DEFAULT_ON.has(id) });
	return out;
}

export function defaultDashboardSettings(tracks: TrackConfig = loadTracksFromStorage()): DashboardSettings {
	return { cards: normalizeCards(null), tracks, window: '24h', expandPools: false, hiddenPools: [] };
}

// The first load seeds the homepage's track options from the shared ones, so
// splitting them off the Timeline page changes nothing anyone has already set.
export function loadDashboardSettings(): DashboardSettings {
	const base = defaultDashboardSettings();
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		if (!raw) return base;
		const s = JSON.parse(raw) as Partial<DashboardSettings>;
		return {
			cards: normalizeCards(s.cards),
			tracks: { ...base.tracks, ...(s.tracks ?? {}), showSparkline: false },
			window: PRESETS.some(p => p.key === s.window) ? (s.window as string) : base.window,
			expandPools: s.expandPools === true,
			hiddenPools: Array.isArray(s.hiddenPools) ? s.hiddenPools.filter(p => typeof p === 'string') : [],
		};
	} catch {
		return base;
	}
}

export interface DashboardSlice {
	dashboard: DashboardSettings;
	dashboardSettingsOpen: boolean;
	setDashboard: (patch: Partial<DashboardSettings>) => void;
	setDashboardTracks: (patch: Partial<TrackConfig>) => void;
	setDashboardSettingsOpen: (open: boolean) => void;
}

export const createDashboardSlice: StateCreator<DashboardSlice, [], [], DashboardSlice> = set => {
	const save = (next: DashboardSettings) => {
		try {
			localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
		} catch {
			// storage blocked: the change still applies for this session
		}
		return { dashboard: next };
	};
	return {
		dashboard: loadDashboardSettings(),
		dashboardSettingsOpen: false,
		setDashboard: patch => set(s => save({ ...s.dashboard, ...patch })),
		setDashboardTracks: patch => set(s => save({ ...s.dashboard, tracks: { ...s.dashboard.tracks, ...patch } })),
		setDashboardSettingsOpen: open => set({ dashboardSettingsOpen: open }),
	};
};
