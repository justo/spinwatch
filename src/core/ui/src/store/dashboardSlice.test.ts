import { describe, test, expect, beforeEach } from 'vitest';
import { create } from 'zustand';
import {
	createDashboardSlice,
	loadDashboardSettings,
	normalizeCards,
	STAT_CARD_IDS,
	type DashboardSlice,
} from './dashboardSlice';

const makeStore = () => create<DashboardSlice>()((...a) => createDashboardSlice(...a));

describe('dashboardSlice', () => {
	beforeEach(() => localStorage.clear());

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

	test('an unknown stored window falls back to 24h', () => {
		localStorage.setItem('spinwatch:dashboard', JSON.stringify({ window: '2y' }));
		expect(loadDashboardSettings().window).toBe('24h');
	});
});
