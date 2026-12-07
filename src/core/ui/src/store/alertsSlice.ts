import type { StateCreator } from 'zustand';
import { type Alert, api } from '../api';

// The store holds only *active* alerts, keyed by id. An SSE 'alert' event carries
// the full row; if it arrives cleared, we drop it from the map.
export type AlertsSlice = {
	alerts: Record<number, Alert>;
	alertsLoaded: boolean;
	alertsError: boolean;
	alertsPending: boolean;
	setAlerts: (alerts: Alert[]) => void;
	upsertAlert: (alert: Alert) => void;
	loadAlerts: () => Promise<void>;
};

export const createAlertsSlice: StateCreator<AlertsSlice, [], [], AlertsSlice> = (set, get) => ({
	alerts: {},
	alertsLoaded: false,
	alertsError: false,
	alertsPending: false,

	setAlerts: alerts => {
		const map: Record<number, Alert> = {};
		for (const a of alerts) {
			if (a.cleared_at === null) map[a.id] = a;
		}
		set({ alerts: map, alertsLoaded: true, alertsError: false });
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
		set({ alertsPending: true });
		try {
			const res = await api.getAlerts();
			get().setAlerts(res.alerts);
		} catch {
			set({ alertsError: true });
		} finally {
			set({ alertsPending: false });
		}
	},
});
