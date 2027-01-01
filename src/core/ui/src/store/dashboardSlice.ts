import { isPreview } from '../previewMode';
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
	showVersionMarkers: boolean;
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
	return {
		cards: normalizeCards(null),
		tracks,
		window: '24h',
		expandPools: false,
		showVersionMarkers: false,
		hiddenPools: [],
	};
}

const MARKER_STYLES: ReadonlySet<string> = new Set(['line', 'caret']);

// Only known keys of the right type survive; anything else keeps the shared value.
function parseTracks(raw: unknown, base: TrackConfig): TrackConfig {
	const t = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
	const bool = (k: 'showProcessEvents' | 'showPlatterIo') => (typeof t[k] === 'boolean' ? (t[k] as boolean) : base[k]);
	return {
		showSparkline: false,
		showProcessEvents: bool('showProcessEvents'),
		showPlatterIo: bool('showPlatterIo'),
		nowMarkerStyle: MARKER_STYLES.has(t.nowMarkerStyle as string)
			? (t.nowMarkerStyle as TrackConfig['nowMarkerStyle'])
			: base.nowMarkerStyle,
	};
}

// Missing track options are seeded from the shared ones, so splitting them off
// the Timeline page changes nothing anyone has already set.
export function parseDashboardSettings(raw: unknown): DashboardSettings {
	const base = defaultDashboardSettings();
	if (!raw || typeof raw !== 'object') return base;
	const s = raw as Partial<DashboardSettings>;
	return {
		cards: normalizeCards(s.cards),
		tracks: parseTracks(s.tracks, base.tracks),
		window: PRESETS.some(p => p.key === s.window) ? (s.window as string) : base.window,
		expandPools: s.expandPools === true,
		showVersionMarkers: s.showVersionMarkers === true,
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

// Set by an edit and cleared by the save that carries it, so an edit whose save
// failed is still sent, not overwritten, on the next load.
const UNSAVED_KEY = 'spinwatch:dashboard:unsaved';

function storage(fn: (s: Storage) => void) {
	try {
		fn(localStorage);
	} catch {
		// storage blocked: this tab still holds the settings
	}
}

const hasUnsaved = () => {
	try {
		return localStorage.getItem(UNSAVED_KEY) === '1';
	} catch {
		return false;
	}
};

export const SAVE_DELAY_MS = 400;

export interface DashboardSlice {
	dashboard: DashboardSettings;
	dashboardSettingsOpen: boolean;
	/** 'idle' until the server copy is read; an unsaved edit wins over it. */
	dashboardSync: 'idle' | 'loading' | 'synced';
	/** The last save was refused; the edit stays in this browser and is sent again. */
	dashboardSaveFailed: boolean;
	setDashboard: (patch: Partial<DashboardSettings>) => void;
	setDashboardTracks: (patch: Partial<TrackConfig>) => void;
	setDashboardSettingsOpen: (open: boolean) => void;
	syncDashboard: () => Promise<void>;
}

export const createDashboardSlice: StateCreator<DashboardSlice, [], [], DashboardSlice> = (set, get) => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let unsaved = false;
	const cache = (next: DashboardSettings) => storage(s => s.setItem(STORAGE_KEY, JSON.stringify(next)));
	const upload = async () => {
		const sent = get().dashboard;
		try {
			await api.putPreference('dashboard', sent);
			// A newer edit made while this was in flight is still unsaved.
			if (get().dashboard === sent) {
				unsaved = false;
				storage(s => s.removeItem(UNSAVED_KEY));
			}
			set({ dashboardSaveFailed: false });
		} catch {
			set({ dashboardSaveFailed: true });
		}
	};
	// A drag fires a change per row crossed; one PUT once it settles.
	const save = (next: DashboardSettings) => {
		if (isPreview) return { dashboard: next };
		cache(next);
		unsaved = true;
		storage(s => s.setItem(UNSAVED_KEY, '1'));
		clearTimeout(timer);
		timer = setTimeout(upload, SAVE_DELAY_MS);
		return { dashboard: next };
	};
	return {
		dashboard: loadDashboardSettings(),
		dashboardSettingsOpen: false,
		dashboardSync: 'idle',
		dashboardSaveFailed: false,
		setDashboard: patch => set(s => save({ ...s.dashboard, ...patch })),
		setDashboardTracks: patch => set(s => save({ ...s.dashboard, tracks: { ...s.dashboard.tracks, ...patch } })),
		setDashboardSettingsOpen: open => set({ dashboardSettingsOpen: open }),
		syncDashboard: async () => {
			if (get().dashboardSync !== 'idle') return;
			set({ dashboardSync: 'loading' });
			try {
				const { value } = await api.getPreference('dashboard');
				// Nothing stored (a fresh or reset database) reads as the defaults; this
				// browser's cache is never pushed back, or a reset would undo itself.
				if (unsaved || hasUnsaved()) await upload();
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
