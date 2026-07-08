import type { StateCreator } from 'zustand';
import { type Alert, api } from '../api';

// The store holds only *active* alerts, keyed by id. An SSE 'alert' event carries
// the full row; if it arrives cleared, we drop it from the map.
export type AlertsSlice = {
	alerts: Record<number, Alert>;
	setAlerts: (alerts: Alert[]) => void;
	upsertAlert: (alert: Alert) => void;
	loadAlerts: () => Promise<void>;
};

export const createAlertsSlice: StateCreator<AlertsSlice, [], [], AlertsSlice> = (set, get) => ({
	alerts: {},

	setAlerts: alerts => {
		const map: Record<number, Alert> = {};
		for (const a of alerts) {
			if (a.cleared_at === null) map[a.id] = a;
		}
		set({ alerts: map });
	},

	upsertAlert: alert => {
		set(state => {
			const next = { ...state.alerts };
			if (alert.cleared_at !== null) {
				delete next[alert.id];
			} else {
				next[alert.id] = alert;
			}
			return { alerts: next };
		});
	},

	loadAlerts: async () => {
		const res = await api.getAlerts();
		get().setAlerts(res.alerts);
	},
});
