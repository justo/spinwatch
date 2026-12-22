import type { StateCreator } from 'zustand';

export type ConnectionSlice = {
	connectionStatus: 'connecting' | 'connected' | 'disconnected';
	// The live stream has been down past its grace period, so pushed state may be out of date.
	connectionStale: boolean;
	setConnectionStatus: (status: ConnectionSlice['connectionStatus']) => void;
	setConnectionStale: (stale: boolean) => void;
};

export const createConnectionSlice: StateCreator<ConnectionSlice, [], [], ConnectionSlice> = set => ({
	connectionStatus: 'disconnected',
	connectionStale: false,

	setConnectionStatus: status => {
		set({ connectionStatus: status });
	},

	setConnectionStale: stale => {
		set({ connectionStale: stale });
	},
});
