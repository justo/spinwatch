import type { StateCreator } from 'zustand';

// Identity detail panel selection (#171).
//
// Selection lives in the store rather than in the panel because three unrelated
// surfaces open the same panel — a timeline process pill, an Events table row,
// and a Wake Causes row — and two of them are not ancestors of it in the tree.
// One piece of shared state is what makes "the same panel, wherever you click"
// true rather than three lookalike panels.
//
// It holds an id, never a fetched identity: the panel owns its own request, so a
// re-open of the same id is a cache decision in one place instead of a
// half-populated object living in global state.
export type IdentitySelection = {
	id: number;
	// How many distinct identities the thing that was clicked actually covered.
	// 1 for a timeline pill or an attribution row, which are identity-grained
	// already; more for a Wake Causes row, which groups by process *name*. The
	// panel qualifies itself when this is above 1 rather than presenting one
	// command line as if it described the whole group.
	siblingCount: number;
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

// The detail panel renders one of several bodies. The panel *shell* — focus
// return, Escape, open/close, the drawer chrome — is identical for all of them,
// so the discriminator lives here and only the body switches. Adding a third
// kind (a multi-identity cluster is the obvious next one) means one variant
// here and one body component, not another panel.
export type DetailSelection =
	| ({ kind: 'identity' } & IdentitySelection)
	| ({ kind: 'maintenance' } & MaintenanceSelection);

export type IdentitySlice = {
	selectedDetail: DetailSelection | null;
	openIdentity: (id: number, opts?: { siblingCount?: number }) => void;
	openMaintenance: (sel: MaintenanceSelection) => void;
	closeIdentity: () => void;
};

export const createIdentitySlice: StateCreator<IdentitySlice, [], [], IdentitySlice> = set => ({
	selectedDetail: null,
	openIdentity: (id, opts) => set({ selectedDetail: { kind: 'identity', id, siblingCount: opts?.siblingCount ?? 1 } }),
	openMaintenance: sel => set({ selectedDetail: { kind: 'maintenance', ...sel } }),
	closeIdentity: () => set({ selectedDetail: null }),
});
