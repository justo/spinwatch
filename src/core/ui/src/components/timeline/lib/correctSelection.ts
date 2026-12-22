import { isCauseBar, isMaintenanceBar, isProcessBar, type TimelineBar } from '@spinwatch/shared';
import type { WakeEvent } from '../../../api';
import { CORRECTION_SLACK_MS } from '../../../hooks/useWakeCorrections';
import type { DetailSelection } from '../../../store/identitySlice';
import { causeFromDatum, groupFromDatum, sessionFromDatum } from './processSelection';

/** The pool and time a drawer selection describes, or null when a correction cannot change it. */
export function selectionSpan(sel: DetailSelection | null): { pool: string; from: number; to: number } | null {
	if (!sel || sel.superseded) return null;
	const span = 'session' in sel ? sel.session : sel.kind === 'identity' ? null : sel;
	if (!span) return null;
	const growing = 'open' in span && span.open;
	return { pool: span.pool, from: span.startedAt, to: growing ? Date.now() : (span.endedAt ?? Date.now()) };
}

export function wakeIds(sel: DetailSelection): number[] {
	if (sel.kind === 'maintenance') return [];
	return (sel.kind === 'cause' ? sel.wakeEventIds : sel.session?.wakeEventIds) ?? [];
}

export function correctionTouches(sel: DetailSelection | null, wake: WakeEvent): boolean {
	const span = selectionSpan(sel);
	if (!sel || !span) return false;
	if (wakeIds(sel).includes(wake.id)) return true;
	// A wake it did not carry can still newly land on this process, or on a maintenance run.
	if (sel.kind === 'cause' || wake.pool !== span.pool) return false;
	if (sel.kind === 'identity' && wake.identity_id !== sel.id) return false;
	if (sel.kind === 'group' && wake.waker_process !== sel.name) return false;
	const at = wake.woken_at * 1000;
	return at >= span.from - CORRECTION_SLACK_MS && at <= span.to + CORRECTION_SLACK_MS;
}

/**
 * The selection as the re-read `bars` now draw it. A single event nothing draws any more follows its
 * wake ID to the one bar now carrying it; otherwise it comes back marked superseded.
 */
export function correctedSelection(sel: DetailSelection, bars: TimelineBar[]): DetailSelection {
	const span = selectionSpan(sel);
	if (!span) return sel;
	const here = bars.filter(b => b.pool === span.pool);

	if (sel.kind === 'maintenance') {
		const bar = here.filter(isMaintenanceBar).find(b => b.operation === sel.operation && b.startedAt === sel.startedAt);
		return bar ? { ...sel, endedAt: bar.endedAt, wokeDisk: !!bar.wokeDisk } : sel;
	}

	const ids = wakeIds(sel);
	const carries = (b: TimelineBar) =>
		(isProcessBar(b) || isCauseBar(b)) && !!b.wakeEventIds?.some(id => ids.includes(id));
	let count: number;

	if (sel.kind === 'cause') {
		count = sel.count;
		const same = here.filter(isCauseBar).filter(b => b.source === sel.source && b.name === sel.name && carries(b));
		const cause = same.length === count ? causeFromDatum(same) : null;
		if (cause) return { kind: 'cause', ...cause };
	} else {
		const { sessionId, clusterSessionIds, count: events = 1 } = sel.session ?? {};
		count = events;
		const mine = here.filter(isProcessBar).filter(b => {
			if (sel.kind === 'group' ? b.process !== sel.name : b.identityId !== sel.id) return false;
			if (sessionId) return !b.fromWake && b.id === sessionId;
			if (count === 1 || b.fromWake) return carries(b);
			return clusterSessionIds?.includes(b.id);
		});
		if (sel.kind === 'group') {
			const group = mine.length === count ? groupFromDatum(mine) : null;
			return group ? { kind: 'group', ...group } : { ...sel, superseded: true };
		}
		const session = mine.length === count ? sessionFromDatum(mine) : null;
		if (session) return { kind: 'identity', id: sel.id, session };
	}

	const moved = count === 1 ? here.filter(carries) : [];
	if (moved.length === 1) {
		const cause = causeFromDatum(moved);
		if (cause) return { kind: 'cause', ...cause };
		const session = sessionFromDatum(moved);
		const bar = moved[0];
		if (session && isProcessBar(bar) && bar.identityId != null)
			return { kind: 'identity', id: bar.identityId, session };
	}
	return { ...sel, superseded: true };
}
