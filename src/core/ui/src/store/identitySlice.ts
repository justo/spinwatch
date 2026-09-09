import type { StateCreator } from 'zustand';
import type { SessionSpan } from '../components/timeline/lib/processSelection';

// What a timeline bar opens (#171). In the store rather than in the timeline
// because the panel is app-level, mounted beside the routes.
//
// It holds an id, never a fetched identity: the panel owns its own request, so
// re-opening the same id is a cache decision in one place.
export type IdentitySelection = {
	id: number;
	// The instance that was clicked. Absent only for a bar that predates
	// identities, where there is nothing to show but the process itself.
	session?: SessionSpan;
};

// What a maintenance bar opens (#210). Carried whole rather than by id: unlike
// an identity there is nothing further to fetch — the span is the entire fact,
// and a round trip to re-read four columns would be ceremony.
export type MaintenanceSelection = {
	pool: string;
	operation: string;
	startedAt: number;
	endedAt: number | null;
	/**
	 * Whether this run is what spun the pool up. Carried on the selection like
	 * everything else here: the bar already knows, and re-deriving it would mean
	 * a round trip to re-read one boolean.
	 */
	wokeDisk: boolean;
};

// The panel shell — focus return, Escape, open/close, drawer chrome — is
// identical for every body, so the discriminator lives here and only the body
// switches. A third kind means one variant here and one component, not another
// panel.
export type DetailSelection =
	| ({ kind: 'identity' } & IdentitySelection)
	| ({ kind: 'maintenance' } & MaintenanceSelection);

// The panel's whole state, as one value: what `useDetailHistory` writes into a
// history entry and reads back on a Back, so it has to be serialisable and
// complete.
export type DetailState = { detail: DetailSelection | null };

export type IdentitySlice = {
	selectedDetail: DetailSelection | null;
	openIdentity: (id: number, opts?: { session?: SessionSpan }) => void;
	openMaintenance: (sel: MaintenanceSelection) => void;
	closeIdentity: () => void;
	/** Adopt a state wholesale — what a Back or Forward restores. */
	restoreDetail: (state: DetailState) => void;
};

export const createIdentitySlice: StateCreator<IdentitySlice, [], [], IdentitySlice> = set => ({
	selectedDetail: null,
	openIdentity: (id, opts) => set({ selectedDetail: { kind: 'identity', id, session: opts?.session } }),
	openMaintenance: sel => set({ selectedDetail: { kind: 'maintenance', ...sel } }),
	closeIdentity: () => set({ selectedDetail: null }),
	restoreDetail: ({ detail }) => set({ selectedDetail: detail }),
});
