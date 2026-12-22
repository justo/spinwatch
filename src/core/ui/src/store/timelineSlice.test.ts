import { describe, test, expect, beforeEach } from 'vitest';
import { create } from 'zustand';
import { createDrivesSlice, type DrivesSlice } from './drivesSlice';
import { createConnectionSlice, type ConnectionSlice } from './connectionSlice';
import { createTimelineSlice, toTimelineWakeBar, type TimelineSlice } from './timelineSlice';

type TestState = DrivesSlice & ConnectionSlice & TimelineSlice;

function makeStore() {
	return create<TestState>()((...a) => ({
		...createDrivesSlice(...a),
		...createConnectionSlice(...a),
		...createTimelineSlice(...a),
	}));
}

describe('timelineSlice', () => {
	beforeEach(() => {
		localStorage.clear();
	});

	test('setTrackConfig({ showSparkline: false }) — showProcessEvents stays true', () => {
		const store = makeStore();
		store.getState().setTrackConfig({ showSparkline: false });

		const { tracks } = store.getState();
		expect(tracks.showSparkline).toBe(false);
		expect(tracks.showProcessEvents).toBe(true);
	});

	test('setTrackConfig writes merged config to localStorage', () => {
		const store = makeStore();
		store.getState().setTrackConfig({ showSparkline: false });

		const raw = localStorage.getItem('spinwatch:tracks');
		expect(raw).not.toBeNull();
		const parsed = JSON.parse(raw!);
		expect(parsed.showSparkline).toBe(false);
		expect(parsed.showProcessEvents).toBe(true);
	});

	test('store initialises from localStorage but keeps the disabled sparkline off', () => {
		localStorage.setItem('spinwatch:tracks', JSON.stringify({ showSparkline: true, showProcessEvents: false }));

		const store = makeStore();
		const { tracks } = store.getState();
		expect(tracks.showSparkline).toBe(false);
		expect(tracks.showProcessEvents).toBe(false);
	});
});

describe('toTimelineWakeBar', () => {
	test('keeps a confirmed flush and its detail separate from a possible explanation', () => {
		const bar = toTimelineWakeBar({
			type: 'wake',
			id: 8,
			source: 'txg',
			process_name: 'ZFS txg sync',
			raw_process_name: null,
			identity_id: null,
			container_id: null,
			container_name: null,
			pool: 'tank',
			dataset: null,
			first_event_at: 100,
			last_event_at: 101,
			read_count: 0,
			write_count: 0,
			confidence: 'medium',
			detail: 'txg 14',
			known_cause: null,
			container_image: null,
			compose_project: null,
			compose_service: null,
			possible_cause: {
				source: 'journal',
				name: 'SMART test',
				detail: 'SMART long test · cron job',
				confidence: 'medium',
			},
		});
		expect(bar).toMatchObject({
			kind: 'cause',
			source: 'txg',
			name: 'ZFS txg sync',
			detail: 'txg 14',
			possibleCause: { detail: 'SMART long test · cron job', confidence: 'medium' },
		});
	});
});

describe('timeline view state', () => {
	test('creates and patches a group view', () => {
		const store = makeStore();
		store.getState().setView('dashboard', { start: 0, end: 100, preset: '24h' });
		expect(store.getState().views.dashboard).toMatchObject({ start: 0, end: 100, preset: '24h', hoverTime: null });
	});

	test('merges patches without dropping prior fields', () => {
		const store = makeStore();
		store.getState().setView('dashboard', { start: 0, end: 100, preset: '24h' });
		store.getState().setView('dashboard', { hoverTime: 42, hoverOrigin: { panel: 'sda', track: 'power' } });
		const v = store.getState().views.dashboard;
		expect(v).toMatchObject({ start: 0, end: 100, preset: '24h', hoverTime: 42 });
		expect(v.hoverOrigin).toEqual({ panel: 'sda', track: 'power' });
	});

	test('keeps groups independent', () => {
		const store = makeStore();
		store.getState().setView('dashboard', { start: 0, end: 100, preset: '24h' });
		store.getState().setView('compare', { start: 0, end: 200, preset: '7d' });
		expect(store.getState().views.dashboard.end).toBe(100);
		expect(store.getState().views.compare.end).toBe(200);
	});
});

describe('follow (#188)', () => {
	beforeEach(() => localStorage.clear());

	const seedView = (store: ReturnType<typeof makeStore>, follow: boolean) =>
		store.getState().setView('g', { start: 1_000, end: 5_000, preset: null, follow });

	test('advances a following window to the new instant, keeping its span', () => {
		const store = makeStore();
		seedView(store, true);
		store.getState().advanceFollow('g', 9_000);
		const v = store.getState().views.g!;
		expect(v.end).toBe(9_000);
		expect(v.end - v.start).toBe(4_000);
	});

	test('leaves a window alone when the group is not following', () => {
		const store = makeStore();
		seedView(store, false);
		store.getState().advanceFollow('g', 9_000);
		expect(store.getState().views.g).toMatchObject({ start: 1_000, end: 5_000 });
	});

	test('ignores a group with no view yet', () => {
		const store = makeStore();
		store.getState().advanceFollow('nope', 9_000);
		expect(store.getState().views.nope).toBeUndefined();
	});

	test('survives a reload per group', () => {
		seedView(makeStore(), true);
		const reloaded = makeStore();
		reloaded.getState().setView('g', { start: 0, end: 1 });
		reloaded.getState().setView('other', { start: 0, end: 1 });
		expect(reloaded.getState().views.g?.follow).toBe(true);
		expect(reloaded.getState().views.other?.follow).toBe(false);
	});

	test('forgets a group once follow is turned off', () => {
		const store = makeStore();
		seedView(store, true);
		store.getState().setView('g', { follow: false });
		const fresh = makeStore();
		fresh.getState().setView('g', { start: 0, end: 1 });
		expect(fresh.getState().views.g?.follow).toBe(false);
	});
});
