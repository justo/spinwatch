import { useEffect, useState } from 'react';
import { api } from '../api';
import type { WakeCause, AttributionSource } from '../api';
import { Link } from 'react-router';
import { Card } from './ui/Card';
import { causePath, processPath } from './identity/route';
import { useStore, selectView } from '../store';
import { fmtDur } from './timeline/lib/format';

// Tooltip text for the badge shown beside non-file wake causes.
const SOURCE_TITLE: Record<AttributionSource, string> = {
	file: 'Userspace file access',
	zfs: 'Detected from ZFS pool maintenance (scrub/resilver/trim)',
	txg: 'Detected from a ZFS transaction-group flush of pending writes',
	journal: 'Detected from host-daemon activity in the system journal',
};

// A wheel-zoom commits a window per step; wait for it to settle before asking.
const FETCH_DEBOUNCE_MS = 250;
// A window whose right edge rides the clock is re-asked at most this often.
const LIVE_REFRESH_MS = 60_000;
const FALLBACK_SPAN_MS = 24 * 3600 * 1000;

interface Loaded {
	rows: WakeCause[];
	label: string;
}

// Counts the wakes inside `group`'s visible timeline window, and lights a row's
// bars on that timeline while the cursor is on it.
export function WakeCausesCard({ group }: { group: string }) {
	const viewStart = useStore(s => selectView(group)(s)?.start ?? 0);
	const viewEnd = useStore(s => selectView(group)(s)?.end ?? 0);
	const follow = useStore(s => selectView(group)(s)?.follow ?? false);
	const setCauseHighlight = useStore(s => s.setCauseHighlight);
	// Until a timeline seeds the group (none renders with no drives), the last 24h.
	const [clock, setClock] = useState(() => Date.now());
	useEffect(() => {
		if (viewEnd) return;
		const t = setInterval(() => setClock(Date.now()), LIVE_REFRESH_MS);
		return () => clearInterval(t);
	}, [viewEnd]);

	const span = viewEnd ? viewEnd - viewStart : FALLBACK_SPAN_MS;
	const end = viewEnd || clock;
	// A live edge is rounded up, so a follow tick inside the same minute asks nothing new.
	const live = follow || !viewEnd;
	const to = live ? Math.ceil(end / LIVE_REFRESH_MS) * LIVE_REFRESH_MS : end;
	const from = to - span;
	const label = `${viewEnd ? 'VISIBLE' : 'LAST'} · ${fmtDur(span)}`;

	const [data, setData] = useState<Loaded | null>(null);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		const ctrl = new AbortController();
		const timer = setTimeout(() => {
			api
				.getWakeCauses({ from: Math.floor(from / 1000), to: Math.ceil(to / 1000) }, ctrl.signal)
				.then(rows => {
					setData({ rows, label });
					setFailed(false);
				})
				.catch(() => {
					if (!ctrl.signal.aborted) setFailed(true);
				});
		}, FETCH_DEBOUNCE_MS);
		return () => {
			clearTimeout(timer);
			ctrl.abort();
		};
	}, [from, to, label]);

	// A refetch can drop the hovered row without the pointer ever leaving it.
	useEffect(() => {
		const hovered = useStore.getState().causeHighlight[group];
		if (!hovered) return;
		const rows = failed ? [] : (data?.rows ?? []);
		if (!rows.some(r => r.process === hovered.process && r.source === hovered.source)) setCauseHighlight(group, null);
	}, [data, failed, group, setCauseHighlight]);

	useEffect(() => () => setCauseHighlight(group, null), [group, setCauseHighlight]);

	const rows = data?.rows ?? null;
	const total = (rows ?? []).reduce((s, r) => s + r.wakes, 0);
	const maxWakes = rows && rows.length > 0 ? rows[0].wakes : 0;

	return (
		<Card title="WAKE CAUSES" meta={data?.label ?? label} flush>
			{failed ? (
				<div className="loading" style={{ padding: 24, color: 'var(--color-muted)' }}>
					Could not load wake causes.
				</div>
			) : rows === null ? (
				<div className="loading" style={{ padding: 24 }}>
					Loading…
				</div>
			) : rows.length === 0 ? (
				<div className="loading" style={{ padding: 24, color: 'var(--color-muted)' }}>
					No attributed wakes in this period.
				</div>
			) : (
				<table className="sw-table sw-wake-table">
					<thead>
						<tr>
							<th style={{ width: '40%', paddingLeft: 14 }}>CAUSE</th>
							<th style={{ width: '16%', textAlign: 'right' }}>WAKES</th>
							<th style={{ width: '30%' }}>SHARE</th>
							<th style={{ width: '14%', textAlign: 'right', paddingRight: 14 }}>PEAK</th>
						</tr>
					</thead>
					<tbody onPointerLeave={() => setCauseHighlight(group, null)}>
						{rows.map(row => {
							const pct = total > 0 ? Math.round((row.wakes / total) * 100) : 0;
							const barW = maxWakes > 0 ? Math.round((row.wakes / maxWakes) * 100) : 0;
							const hiWake = row.wakes > 200;
							return (
								<tr
									key={`${row.process}${row.source}`}
									onPointerEnter={() => setCauseHighlight(group, { process: row.process, source: row.source })}
									onPointerLeave={() => setCauseHighlight(group, null)}
								>
									<td style={{ paddingLeft: 14 }}>
										{/* A cause is grouped by process name, so it may cover several
										    processes; the page is told how many and qualifies itself.
										    A non-file cause has no identity but has a page of its own
										    (#210); only a pre-#78 wake, which has neither, stays text. */}
										{row.identity_id === null ? (
											row.source === 'file' ? (
												<span className="sw-mono" style={{ fontSize: 11, color: 'var(--fg-1)' }}>
													{row.process}
												</span>
											) : (
												<Link
													to={causePath(row.source, row.process)}
													className="sw-linkish sw-mono"
													style={{ fontSize: 11, color: 'var(--fg-1)' }}
													title="Everything collected about this cause"
												>
													{row.process}
												</Link>
											)
										) : (
											<Link
												to={
													processPath(row.identity_id) +
													(row.identity_count > 1 ? `?siblings=${row.identity_count}` : '')
												}
												className="sw-linkish sw-mono"
												style={{ fontSize: 11, color: 'var(--fg-1)' }}
												title="Everything collected about this process"
											>
												{row.process}
											</Link>
										)}
										{row.source !== 'file' && (
											<span
												title={SOURCE_TITLE[row.source]}
												style={{
													marginLeft: 6,
													padding: '0 5px',
													borderRadius: 4,
													fontSize: 9,
													background: 'var(--color-low-power, #b98)',
													color: '#000',
												}}
											>
												{row.source.toUpperCase()}
											</span>
										)}
									</td>
									<td
										className={'sw-tnum' + (hiWake ? ' sw-num--warn' : '')}
										style={{ textAlign: 'right', fontSize: 12 }}
									>
										{row.wakes.toLocaleString()}
									</td>
									<td>
										<div className="sw-wake-share">
											<div className="sw-wake-bar-track">
												<div
													className="sw-wake-bar-fill"
													style={{
														width: barW + '%',
														background: hiWake ? 'var(--warn)' : 'var(--accent-dim)',
													}}
												/>
											</div>
											<span className="sw-wake-pct">{pct}%</span>
										</div>
									</td>
									<td className="sw-wake-peak" style={{ textAlign: 'right', paddingRight: 14 }}>
										{row.peak}/hr
									</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			)}

			<div className="sw-wake-foot">
				<span>{rows?.length ?? 0} causes</span>
				<span>{total.toLocaleString()} total wakes</span>
			</div>
		</Card>
	);
}
