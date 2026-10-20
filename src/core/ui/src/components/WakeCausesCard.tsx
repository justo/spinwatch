import { useEffect, useState } from 'react';
import { api } from '../api';
import type { WakeCause, AttributionSource } from '../api';
import { Link } from 'react-router';
import { Card } from './ui/Card';
import { causePath, processPath } from './identity/route';
import { useStore, selectView } from '../store';
import { fmtDur } from './timeline/lib/format';
import { presetWindow } from './timeline/lib/timeWindow';

// Tooltip text for the badge shown beside non-file wake causes.
const SOURCE_TITLE: Record<AttributionSource, string> = {
	file: 'Userspace file access',
	zfs: 'Detected from ZFS pool maintenance (scrub/resilver/trim)',
	txg: 'Detected from a ZFS transaction-group flush of pending writes',
	journal: 'Detected from host-daemon activity in the system journal',
};

// A wheel-zoom commits a window per step; wait for it to settle before asking.
const FETCH_DEBOUNCE_MS = 250;

// Counts the wakes inside `group`'s visible timeline window, and lights a row's
// bars on that timeline while the cursor is on it.
export function WakeCausesCard({ group }: { group: string }) {
	// Until a timeline seeds the group (none renders with no drives), the last 24h.
	const [fallback] = useState(() => presetWindow('24h', Date.now()));
	const start = useStore(s => selectView(group)(s)?.start) || fallback.start;
	const end = useStore(s => selectView(group)(s)?.end) || fallback.end;
	const setCauseHighlight = useStore(s => s.setCauseHighlight);
	const [data, setData] = useState<WakeCause[] | null>(null);

	useEffect(() => {
		const ctrl = new AbortController();
		const timer = setTimeout(() => {
			api
				.getWakeCauses({ from: Math.floor(start / 1000), to: Math.ceil(end / 1000) }, ctrl.signal)
				.then(setData)
				.catch(() => {
					if (!ctrl.signal.aborted) setData([]);
				});
		}, FETCH_DEBOUNCE_MS);
		return () => {
			clearTimeout(timer);
			ctrl.abort();
		};
	}, [start, end]);

	useEffect(() => () => setCauseHighlight(group, null), [group, setCauseHighlight]);

	const total = (data ?? []).reduce((s, r) => s + r.wakes, 0);
	const maxWakes = data && data.length > 0 ? data[0].wakes : 0;

	const span = `VISIBLE · ${fmtDur(end - start)}`;

	return (
		<Card title="WAKE CAUSES" meta={span} flush>
			{data === null ? (
				<div className="loading" style={{ padding: 24 }}>
					Loading…
				</div>
			) : data.length === 0 ? (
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
					<tbody>
						{data.map(row => {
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
				<span>{data?.length ?? 0} causes</span>
				<span>{total.toLocaleString()} total wakes</span>
			</div>
		</Card>
	);
}
