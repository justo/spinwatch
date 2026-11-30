import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { api } from '../api';
import { create } from 'zustand';
import {
	createDashboardSlice,
	loadDashboardSettings,
	normalizeCards,
	SAVE_DELAY_MS,
	STAT_CARD_IDS,
	type DashboardSlice,
} from './dashboardSlice';

const makeStore = () => create<DashboardSlice>()((...a) => createDashboardSlice(...a));

describe('dashboardSlice', () => {
	beforeEach(() => {
		localStorage.clear();
		vi.spyOn(api, 'putPreference').mockResolvedValue({ ok: true });
	});

	test('defaults show the four headline cards, in order', () => {
		const on = normalizeCards(null)
			.filter(c => c.on)
			.map(c => c.id);
		expect(on).toEqual(['live-power', 'saved-24h', 'asleep-24h', 'wakes-24h']);
	});

	test('stored order wins; unknown and duplicate ids drop, new ones append with defaults', () => {
		const cards = normalizeCards([
			{ id: 'wakes-7d', on: true },
			{ id: 'gone', on: true },
			{ id: 'wakes-7d', on: false },
			{ id: 'live-power', on: false },
		]);
		expect(cards.slice(0, 2)).toEqual([
			{ id: 'wakes-7d', on: true },
			{ id: 'live-power', on: false },
		]);
		expect(cards.map(c => c.id).sort()).toEqual([...STAT_CARD_IDS].sort());
		expect(cards.find(c => c.id === 'saved-24h')?.on).toBe(true);
	});

	test('first load seeds track options from the shared timeline settings', () => {
		localStorage.setItem('spinwatch:tracks', JSON.stringify({ showPlatterIo: false, nowMarkerStyle: 'caret' }));
		const s = loadDashboardSettings();
		expect(s.tracks.showPlatterIo).toBe(false);
		expect(s.tracks.nowMarkerStyle).toBe('caret');
	});

	test('changes persist and do not touch the shared track settings', () => {
		const store = makeStore();
		store.getState().setDashboardTracks({ showProcessEvents: false });
		store.getState().setDashboard({ window: '7d', hiddenPools: ['tank'] });
		expect(localStorage.getItem('spinwatch:tracks')).toBeNull();
		const reloaded = loadDashboardSettings();
		expect(reloaded.tracks.showProcessEvents).toBe(false);
		expect(reloaded.window).toBe('7d');
		expect(reloaded.hiddenPools).toEqual(['tank']);
	});

	test('stored track options of the wrong type keep the shared values', () => {
		localStorage.setItem(
			'spinwatch:dashboard',
			JSON.stringify({ tracks: { nowMarkerStyle: 'dot', showPlatterIo: 'no', showProcessEvents: false } }),
		);
		const { tracks } = loadDashboardSettings();
		expect(tracks).toEqual({
			showSparkline: false,
			showProcessEvents: false,
			showPlatterIo: true,
			nowMarkerStyle: 'line',
		});
	});

	test('an unknown stored window falls back to 24h', () => {
		localStorage.setItem('spinwatch:dashboard', JSON.stringify({ window: '2y' }));
		expect(loadDashboardSettings().window).toBe('24h');
	});
});

describe('dashboard settings on the server', () => {
	beforeEach(() => {
		localStorage.clear();
		vi.useFakeTimers();
		vi.restoreAllMocks();
	});
	afterEach(() => vi.useRealTimers());

	test('the server copy replaces this browser’s and is cached', async () => {
		vi.spyOn(api, 'getPreference').mockResolvedValue({
			value: { window: '6h', cards: [{ id: 'wakes-7d', on: true }] },
		});
		const put = vi.spyOn(api, 'putPreference').mockResolvedValue({ ok: true });
		const store = makeStore();
		await store.getState().syncDashboard();
		expect(store.getState().dashboard.window).toBe('6h');
		expect(store.getState().dashboard.cards[0]).toEqual({ id: 'wakes-7d', on: true });
		expect(loadDashboardSettings().window).toBe('6h');
		expect(put).not.toHaveBeenCalled();
		await store.getState().syncDashboard();
		expect(api.getPreference).toHaveBeenCalledTimes(1);
	});

	test('nothing stored reads as the defaults, and this browser’s cache is not pushed back', async () => {
		localStorage.setItem('spinwatch:dashboard', JSON.stringify({ window: '1h' }));
		vi.spyOn(api, 'getPreference').mockResolvedValue({ value: null });
		const put = vi.spyOn(api, 'putPreference').mockResolvedValue({ ok: true });
		const store = makeStore();
		await store.getState().syncDashboard();
		expect(put).not.toHaveBeenCalled();
		expect(store.getState().dashboard.window).toBe('24h');
	});

	test('a refused save is flagged, kept, and sent instead of the server copy on the next load', async () => {
		vi.spyOn(api, 'putPreference').mockRejectedValue(new Error('401'));
		const first = makeStore();
		first.getState().setDashboard({ window: '7d' });
		await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS);
		expect(first.getState().dashboardSaveFailed).toBe(true);

		vi.spyOn(api, 'getPreference').mockResolvedValue({ value: { window: '6h' } });
		const put = vi.spyOn(api, 'putPreference').mockResolvedValue({ ok: true });
		const next = makeStore();
		await next.getState().syncDashboard();
		expect(next.getState().dashboard.window).toBe('7d');
		expect(put).toHaveBeenCalledWith('dashboard', expect.objectContaining({ window: '7d' }));
		expect(next.getState().dashboardSaveFailed).toBe(false);

		const later = makeStore();
		await later.getState().syncDashboard();
		expect(later.getState().dashboard.window).toBe('6h');
	});

	test('an edit made while loading wins over the server copy', async () => {
		let answer!: (v: { value: unknown }) => void;
		vi.spyOn(api, 'getPreference').mockReturnValue(new Promise(r => (answer = r)));
		const put = vi.spyOn(api, 'putPreference').mockResolvedValue({ ok: true });
		const store = makeStore();
		const sync = store.getState().syncDashboard();
		store.getState().setDashboard({ window: '30d' });
		answer({ value: { window: '6h' } });
		await sync;
		expect(store.getState().dashboard.window).toBe('30d');
		expect(put).toHaveBeenCalledWith('dashboard', expect.objectContaining({ window: '30d' }));
	});

	test('edits are saved once they settle', async () => {
		const put = vi.spyOn(api, 'putPreference').mockResolvedValue({ ok: true });
		const store = makeStore();
		store.getState().setDashboard({ window: '1h' });
		store.getState().setDashboard({ window: '7d' });
		expect(put).not.toHaveBeenCalled();
		vi.advanceTimersByTime(SAVE_DELAY_MS);
		expect(put).toHaveBeenCalledTimes(1);
		expect(put).toHaveBeenCalledWith('dashboard', expect.objectContaining({ window: '7d' }));
	});

	test('a failed read leaves the local settings and can be retried', async () => {
		vi.spyOn(api, 'getPreference').mockRejectedValue(new Error('offline'));
		const store = makeStore();
		await store.getState().syncDashboard();
		expect(store.getState().dashboardSync).toBe('idle');
	});
});
