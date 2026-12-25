import { createContext, useCallback, useContext, useState } from 'react';

export const APPLIES_NOW = 'Applies immediately';

export type Outcome = { state: 'applied' | 'waiting' | 'failed' | 'unconfirmed'; note?: string };

export type VisitChange = {
	id: string;
	label: string;
	value: string;
	/** Element id of the control, for the panel's link back to it. */
	anchor: string;
	state: Outcome['state'] | 'applying' | 'saved';
	note?: string;
};

export const ReportChangeContext = createContext<(change: VisitChange, source?: 'refresh') => void>(() => {});

// Newest first; an update to a change already listed keeps its place.
export function mergeChange(list: VisitChange[], change: VisitChange): VisitChange[] {
	const listed = list.some(c => c.id === change.id);
	if (!listed || change.state === 'applying') return [change, ...list.filter(c => c.id !== change.id)];
	return list.map(c => (c.id === change.id ? change : c));
}

export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Core can store a change and then lose the reply, so a failed write is read back before it is
// called a failure. `current` is null when the readback fails too.
export async function writeOrReadBack<T>(write: () => Promise<T>, read: () => Promise<T>) {
	try {
		return { current: await write(), error: undefined };
	} catch (e) {
		const current = await read().catch(() => null);
		return { current, error: message(e) };
	}
}

type Target = Pick<VisitChange, 'id' | 'label' | 'value' | 'anchor'>;

// For a control that saves on use. Runs the change, reports it to the changes panel, and keeps the
// error for the card. `run` returns an Outcome when stored is not the same as in effect.
export function useImmediateChange() {
	const report = useContext(ReportChangeContext);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const apply = useCallback(
		async (target: Target, run: () => Promise<Outcome | void>) => {
			setBusy(true);
			setError(null);
			report({ ...target, state: 'applying' });
			try {
				const outcome = (await run()) ?? { state: 'applied' as const };
				report({ ...target, ...outcome });
			} catch (err) {
				setError(message(err));
				report({ ...target, state: 'failed', note: message(err) });
			} finally {
				setBusy(false);
			}
		},
		[report],
	);

	return { apply, report, busy, error, clearError: useCallback(() => setError(null), []) };
}
