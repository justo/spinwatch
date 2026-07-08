import { createContext, useContext, useMemo, type ReactNode } from 'react';

// A track-element interaction (click today; the kind is open for future gestures).
// `datum` is the track's own data row — the consuming page narrows it by trackId.
export interface TimelineEvent {
	trackId: string;
	panelId: string;
	datum: unknown;
	kind: 'click';
}

export interface TimelineInteractions {
	emit(ev: TimelineEvent): void;
}

// Default is a no-op so a track works outside a provider (tests, the preview) and
// a click simply goes nowhere rather than throwing.
const NOOP: TimelineInteractions = { emit: () => {} };
const Ctx = createContext<TimelineInteractions>(NOOP);

// Pages wrap their timeline in this to receive element clicks (filter/highlight
// elsewhere). Panel gestures stay on the container, so these element events
// coexist via bubbling (design §2.3).
export function TimelineInteractionProvider({
	onEmit,
	children,
}: {
	onEmit: (ev: TimelineEvent) => void;
	children: ReactNode;
}) {
	const value = useMemo<TimelineInteractions>(() => ({ emit: onEmit }), [onEmit]);
	return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useTimelineInteractions(): TimelineInteractions {
	return useContext(Ctx);
}
