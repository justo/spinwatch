import type { StateCreator } from 'zustand';
import type { SessionSpan } from '../components/timeline/lib/processSelection';

// Identity detail panel selection (#171). It lives in the store because three
// unrelated surfaces open the same panel — a timeline process pill, an Events
// row, a Wake Causes row — and two are not its ancestors in the tree.
//
// It holds an id, never a fetched identity: the panel owns its own request, so
// re-opening the same id is a cache decision in one place rather than a
// half-populated object in global state.
export type IdentitySelection = {
	id: number;
	// How many distinct identities the click covered: 1 for a timeline pill or an
	// attribution row, more for a Wake Causes row, which groups by process *name*.
	// Above 1 the panel qualifies itself rather than presenting one command line
	// as if it described the whole group.
	siblingCount: number;
	// The run that was clicked, when the click came from a timeline bar. Present
	// means the panel opens on this run's own figures and offers the identity's
	// all-time view as a second step; absent (an Events row, a Wake Causes row, a
	// deep link) means there is no single run to lead with, so it opens on
	// all-time as it always has.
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

// Which of the two identity views the panel is showing. A click on a timeline
// bar opens on 'event' — that run's own figures — and 'all' is the identity's
// whole history, one link away. Every other opener has no run to show and goes
// straight to 'all'.
export type DetailView = 'event' | 'all';

// The panel's whole state, as one value. It is what `useDetailHistory` writes
// into a history entry and reads back on a Back, so it has to be serialisable
// and complete — anything the panel remembers that is not in here would not
// survive the trip.
export type DetailState = { detail: DetailSelection | null; view: DetailView };

export type IdentitySlice = {
	selectedDetail: DetailSelection | null;
	detailView: DetailView;
	openIdentity: (id: number, opts?: { siblingCount?: number; session?: SessionSpan }) => void;
	openMaintenance: (sel: MaintenanceSelection) => void;
	setDetailView: (view: DetailView) => void;
	closeIdentity: () => void;
	/** Adopt a state wholesale — what a Back or Forward restores. */
	restoreDetail: (state: DetailState) => void;
};

export const createIdentitySlice: StateCreator<IdentitySlice, [], [], IdentitySlice> = set => ({
	selectedDetail: null,
	detailView: 'all',
	// Each open picks its own view: a bar click leads with the run it carries,
	// and anything else has none to lead with. Set here rather than in the panel
	// so re-opening the same identity from a bar starts on the run again instead
	// of wherever the last visit left it.
	openIdentity: (id, opts) =>
		set({
			selectedDetail: { kind: 'identity', id, siblingCount: opts?.siblingCount ?? 1, session: opts?.session },
			detailView: opts?.session ? 'event' : 'all',
		}),
	openMaintenance: sel => set({ selectedDetail: { kind: 'maintenance', ...sel }, detailView: 'all' }),
	setDetailView: view => set({ detailView: view }),
	// The view resets with the close so a closed panel has exactly one state —
	// otherwise the history sync sees two ways of being closed and pushes an
	// entry for the difference.
	closeIdentity: () => set({ selectedDetail: null, detailView: 'all' }),
	restoreDetail: ({ detail, view }) => set({ selectedDetail: detail, detailView: view }),
});
