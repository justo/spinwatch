import { describe, test, expect, beforeEach } from 'vitest';
import { create } from 'zustand';
import { createDrivesSlice, type DrivesSlice } from './drivesSlice';
import { createConnectionSlice, type ConnectionSlice } from './connectionSlice';
import { createTimelineSlice, type TimelineSlice } from './timelineSlice';

type TestState = DrivesSlice & ConnectionSlice & TimelineSlice;

function makeStore() {
	return create<TestState>()((...a) => ({
		...createDrivesSlice(...a),
		...createConnectionSlice(...a),
		...createTimelineSlice(...a),
	}));
}

describe('connectionSlice', () => {
	let store: ReturnType<typeof makeStore>;

	beforeEach(() => {
		store = makeStore();
	});

	test('initial state: connectionStatus is disconnected, not stale', () => {
		const { connectionStatus, connectionStale } = store.getState();
		expect(connectionStatus).toBe('disconnected');
		expect(connectionStale).toBe(false);
	});

	test('setConnectionStatus("connected") — status becomes connected', () => {
		store.getState().setConnectionStatus('connected');
		expect(store.getState().connectionStatus).toBe('connected');
	});

	test('setConnectionStatus("connecting") — status becomes connecting', () => {
		store.getState().setConnectionStatus('connecting');
		expect(store.getState().connectionStatus).toBe('connecting');
	});

	test('setConnectionStale sets and clears the flag', () => {
		store.getState().setConnectionStale(true);
		expect(store.getState().connectionStale).toBe(true);

		store.getState().setConnectionStale(false);
		expect(store.getState().connectionStale).toBe(false);
	});
});
