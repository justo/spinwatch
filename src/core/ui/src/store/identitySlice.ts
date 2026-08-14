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

export type IdentitySlice = {
	selectedIdentity: IdentitySelection | null;
	openIdentity: (id: number, opts?: { siblingCount?: number }) => void;
	closeIdentity: () => void;
};

export const createIdentitySlice: StateCreator<IdentitySlice, [], [], IdentitySlice> = set => ({
	selectedIdentity: null,
	openIdentity: (id, opts) => set({ selectedIdentity: { id, siblingCount: opts?.siblingCount ?? 1 } }),
	closeIdentity: () => set({ selectedIdentity: null }),
});
