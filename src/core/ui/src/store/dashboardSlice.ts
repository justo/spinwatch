import type { StateCreator } from 'zustand';
import { api } from '../api';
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

// Missing track options are seeded from the shared ones, so splitting them off
// the Timeline page changes nothing anyone has already set.
export function parseDashboardSettings(raw: unknown): DashboardSettings {
	const base = defaultDashboardSettings();
	if (!raw || typeof raw !== 'object') return base;
	const s = raw as Partial<DashboardSettings>;
	return {
		cards: normalizeCards(s.cards),
		tracks: { ...base.tracks, ...(s.tracks ?? {}), showSparkline: false },
		window: PRESETS.some(p => p.key === s.window) ? (s.window as string) : base.window,
		expandPools: s.expandPools === true,
		hiddenPools: Array.isArray(s.hiddenPools) ? s.hiddenPools.filter(p => typeof p === 'string') : [],
	};
}

// The server holds the settings; this browser's copy only paints the first frame.
export function loadDashboardSettings(): DashboardSettings {
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		return parseDashboardSettings(raw ? JSON.parse(raw) : null);
	} catch {
		return defaultDashboardSettings();
	}
}

export const SAVE_DELAY_MS = 400;

export interface DashboardSlice {
	dashboard: DashboardSettings;
	dashboardSettingsOpen: boolean;
	/** 'idle' until the server copy is read; an edit made before then wins over it. */
	dashboardSync: 'idle' | 'loading' | 'synced';
	setDashboard: (patch: Partial<DashboardSettings>) => void;
	setDashboardTracks: (patch: Partial<TrackConfig>) => void;
	setDashboardSettingsOpen: (open: boolean) => void;
	syncDashboard: () => Promise<void>;
}

export const createDashboardSlice: StateCreator<DashboardSlice, [], [], DashboardSlice> = (set, get) => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let edited = false;
	const cache = (next: DashboardSettings) => {
		try {
			localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
		} catch {
			// storage blocked: the server copy still holds it
		}
	};
	const upload = () => api.putPreference('dashboard', get().dashboard).catch(() => {});
	// A drag fires a change per row crossed; one PUT once it settles.
	const save = (next: DashboardSettings) => {
		edited = true;
		cache(next);
		clearTimeout(timer);
		timer = setTimeout(upload, SAVE_DELAY_MS);
		return { dashboard: next };
	};
	return {
		dashboard: loadDashboardSettings(),
		dashboardSettingsOpen: false,
		dashboardSync: 'idle',
		setDashboard: patch => set(s => save({ ...s.dashboard, ...patch })),
		setDashboardTracks: patch => set(s => save({ ...s.dashboard, tracks: { ...s.dashboard.tracks, ...patch } })),
		setDashboardSettingsOpen: open => set({ dashboardSettingsOpen: open }),
		syncDashboard: async () => {
			if (get().dashboardSync !== 'idle') return;
			set({ dashboardSync: 'loading' });
			try {
				const { value } = await api.getPreference('dashboard');
				// Nothing stored yet: this browser's settings become the server's.
				if (value === null || edited) await upload();
				else {
					const next = parseDashboardSettings(value);
					cache(next);
					set({ dashboard: next });
				}
				set({ dashboardSync: 'synced' });
			} catch {
				set({ dashboardSync: 'idle' });
			}
		},
	};
};
