import { describe, test, expect, vi } from 'vitest';
import { create } from 'zustand';
import { createAlertsSlice, type AlertsSlice } from './alertsSlice';
import type { Alert } from '../api';

vi.mock('../api', () => ({ api: { getAlerts: vi.fn() } }));

function makeStore() {
	return create<AlertsSlice>()((...a) => ({ ...createAlertsSlice(...a) }));
}

const alert = (overrides: Partial<Alert> & { id: number }): Alert => ({
	id: 0,
	key: 'r:x',
	rule: 'r',
	severity: 'warn',
	title: 'title',
	detail: null,
	context: null,
	raised_at: 1000,
	updated_at: 1000,
	acked_at: null,
	cleared_at: null,
	...overrides,
});

describe('alertsSlice', () => {
	test('setAlerts keeps only active alerts, keyed by id', () => {
		const s = makeStore();
		s.getState().setAlerts([alert({ id: 1 }), alert({ id: 2, cleared_at: 500 })]);
		expect(Object.keys(s.getState().alerts)).toEqual(['1']);
	});

	test('upsertAlert inserts and updates an active alert', () => {
		const s = makeStore();
		s.getState().upsertAlert(alert({ id: 1, detail: 'first' }));
		expect(s.getState().alerts[1]!.detail).toBe('first');
		s.getState().upsertAlert(alert({ id: 1, detail: 'second' }));
		expect(s.getState().alerts[1]!.detail).toBe('second');
	});

	test('upsertAlert removes an alert that arrives cleared', () => {
		const s = makeStore();
		s.getState().upsertAlert(alert({ id: 1 }));
		s.getState().upsertAlert(alert({ id: 1, cleared_at: 2000 }));
		expect(s.getState().alerts[1]).toBeUndefined();
	});
});
