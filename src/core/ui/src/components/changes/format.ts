import {
	CHANGE_MARKER_KINDS,
	CHANGE_MARKER_SOURCES,
	type ChangeComparison,
	type ChangeMarker,
	type ChangeMarkerScope,
	type ComparisonSide,
} from '@spinwatch/shared';

const DAY = 86_400;

export const pct = (share: number | null): string => (share === null ? '—' : `${Math.round(share * 100)}%`);

export const perDay = (rate: number | null): string =>
	rate === null ? '—' : rate >= 10 || Number.isInteger(rate) ? String(Math.round(rate)) : rate.toFixed(1);

export function span(seconds: number): string {
	if (seconds >= DAY) {
		const d = Math.round((seconds / DAY) * 10) / 10;
		return `${d} day${d === 1 ? '' : 's'}`;
	}
	if (seconds >= 3600) {
		const h = Math.round(seconds / 3600);
		return `${h} hour${h === 1 ? '' : 's'}`;
	}
	const m = Math.max(1, Math.round(seconds / 60));
	return `${m} min`;
}

// Better is more asleep and fewer wakes; a change under five points or one wake a day is noise.
export type Trend = 'better' | 'worse' | 'same' | 'unknown';

export function asleepTrend(before: ComparisonSide, after: ComparisonSide): Trend {
	if (before.asleep_share === null || after.asleep_share === null) return 'unknown';
	const d = after.asleep_share - before.asleep_share;
	return Math.abs(d) < 0.05 ? 'same' : d > 0 ? 'better' : 'worse';
}

export function wakeTrend(before: ComparisonSide, after: ComparisonSide): Trend {
	if (before.wakes_per_day === null || after.wakes_per_day === null) return 'unknown';
	const d = after.wakes_per_day - before.wakes_per_day;
	return Math.abs(d) < 1 ? 'same' : d < 0 ? 'better' : 'worse';
}

export function windowCopy(c: ChangeComparison): string {
	if (c.window_seconds === 0) {
		return c.limited_by.includes('now')
			? 'The marker is in the future: nothing to compare yet.'
			: 'No data from before this change is left to compare against.';
	}
	const each = `${span(c.window_seconds)} either side`;
	if (c.limited_by.includes('default')) return each;
	const why = c.limited_by
		.map(l =>
			l === 'now'
				? 'the time since the change'
				: l === 'data'
					? 'the oldest data kept'
					: l === 'marker'
						? 'a neighbouring change'
						: '',
		)
		.join(' and ');
	return `${each}, capped by ${why}`;
}

export const COVERAGE_COPY: Record<ChangeComparison['coverage'], string> = {
	power_poll: 'Observed from power polling',
	daemon_sessions: 'Observed from SpinWatch uptime (before power polling was recorded)',
	mixed: 'Observed from SpinWatch uptime, then power polling',
	none: 'No observation recorded',
};

// Null for an operator marker, whose source badge already says it.
export const kindLabel = (m: ChangeMarker): string | null =>
	m.kind === 'operator' ? null : (CHANGE_MARKER_KINDS[m.kind] ?? m.kind);
export const sourceLabel = (m: ChangeMarker) => CHANGE_MARKER_SOURCES[m.source] ?? m.source;

export function scopeLabel(scope: ChangeMarkerScope, driveName?: (id: number) => string | undefined): string {
	if (scope.type === 'system') return 'Whole system';
	if (scope.type === 'pool') return `Pool ${scope.pool}`;
	const name = driveName?.(scope.disk_id) ?? `drive ${scope.disk_id}`;
	return scope.pool ? `${name} · ${scope.pool}` : name;
}

// Whether a marker belongs on a pool's timeline: its own, any of its drives', or the system's.
export function markerOnPool(m: ChangeMarker, pool: string, diskIds: number[]): boolean {
	if (m.scope.type === 'system') return true;
	if (m.scope.type === 'pool') return m.scope.pool === pool;
	return diskIds.includes(m.scope.disk_id) || m.scope.pool === pool;
}
