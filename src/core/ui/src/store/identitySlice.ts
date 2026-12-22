import type { StateCreator } from 'zustand';
import type { ScheduledMatch } from '@spinwatch/shared';
import type { CauseSpan, SessionSpan } from '../components/timeline/lib/processSelection';

// What a timeline bar opens (#171). In the store rather than in the timeline
// because the panel is app-level, mounted beside the routes.
//
// It holds an id, never a fetched identity: the panel owns its own request, so
// re-opening the same id is a cache decision in one place.
export type IdentitySelection = {
	id: number;
	// Absent only for a bar recorded before events were captured.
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
	scheduled?: ScheduledMatch | null;
};

// What a process-less cause bar opens: the bar is the whole fact, as for maintenance.
export type CauseSelection = CauseSpan;

// Several identities listed under one name: there is no single process to describe.
export type GroupSelection = { name: string; session: SessionSpan };

// The panel shell — focus return, Escape, open/close, drawer chrome — is
// identical for every body, so the discriminator lives here and only the body
// switches. A third kind means one variant here and one component, not another
// panel.
export type DetailSelection = (
	| ({ kind: 'identity' } & IdentitySelection)
	| ({ kind: 'maintenance' } & MaintenanceSelection)
	| ({ kind: 'cause' } & CauseSelection)
	| ({ kind: 'group' } & GroupSelection)
) & {
	/** Set when a live correction rewrote the selection, so history replaces it instead of adding a step. */
	correction?: number;
	/** The correction left no single event to show in its place. */
	superseded?: true;
};

// What `useDetailHistory` puts in a history entry, so: serialisable.
export type DetailState = { detail: DetailSelection | null };

export type IdentitySlice = {
	selectedDetail: DetailSelection | null;
	openIdentity: (id: number, opts?: { session?: SessionSpan }) => void;
	openMaintenance: (sel: MaintenanceSelection) => void;
	openCause: (sel: CauseSelection) => void;
	openGroup: (sel: GroupSelection) => void;
	closeIdentity: () => void;
	/** Swap a selection for its corrected self. Ignored once the reader has opened something else. */
	correctDetail: (from: DetailSelection, next: DetailSelection) => void;
	/** Adopt a state wholesale — what a Back or Forward restores. */
	restoreDetail: (state: DetailState) => void;
};

export const createIdentitySlice: StateCreator<IdentitySlice, [], [], IdentitySlice> = set => ({
	selectedDetail: null,
	openIdentity: (id, opts) => set({ selectedDetail: { kind: 'identity', id, session: opts?.session } }),
	openMaintenance: sel => set({ selectedDetail: { kind: 'maintenance', ...sel } }),
	openCause: sel => set({ selectedDetail: { kind: 'cause', ...sel } }),
	openGroup: sel => set({ selectedDetail: { kind: 'group', ...sel } }),
	closeIdentity: () => set({ selectedDetail: null }),
	correctDetail: (from, next) =>
		set(s => {
			const same = JSON.stringify({ ...next, correction: from.correction }) === JSON.stringify(from);
			if (s.selectedDetail !== from || same) return s;
			return { selectedDetail: { ...next, correction: (from.correction ?? 0) + 1 } };
		}),
	restoreDetail: ({ detail }) => set({ selectedDetail: detail }),
});
