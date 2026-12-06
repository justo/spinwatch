import { describe, test, expect, vi } from 'vitest';
import { create } from 'zustand';
import { createAlertsSlice, type AlertsSlice } from './alertsSlice';
import { api, type Alert } from '../api';

vi.mock('../api', () => ({ api: { getAlerts: vi.fn() } }));

function makeStore() {
	return create<AlertsSlice>()((...a) => ({ ...createAlertsSlice(...a) }));
}

const alert = (overrides: Partial<Alert> & { id: number }): Alert => ({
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

	test('a failed load flags an error, keeps the alerts, and never rejects', async () => {
		const s = makeStore();
		vi.mocked(api.getAlerts).mockResolvedValueOnce({ alerts: [alert({ id: 1 })], counts: { total: 1, unacked: 1 } });
		await s.getState().loadAlerts();
		expect(s.getState().alertsLoaded).toBe(true);

		vi.mocked(api.getAlerts).mockRejectedValueOnce(new Error('500'));
		await expect(s.getState().loadAlerts()).resolves.toBeUndefined();
		expect(s.getState().alertsError).toBe(true);
		expect(s.getState().alertsPending).toBe(false);
		expect(s.getState().alerts[1]).toBeDefined();

		vi.mocked(api.getAlerts).mockResolvedValueOnce({ alerts: [], counts: { total: 0, unacked: 0 } });
		await s.getState().loadAlerts();
		expect(s.getState().alertsError).toBe(false);
		expect(s.getState().alerts).toEqual({});
	});

	test('a first load that fails is an error, not "no alerts"', async () => {
		const s = makeStore();
		vi.mocked(api.getAlerts).mockRejectedValueOnce(new TypeError('Failed to fetch'));
		await s.getState().loadAlerts();
		expect(s.getState().alertsError).toBe(true);
		expect(s.getState().alertsLoaded).toBe(false);
	});
});
