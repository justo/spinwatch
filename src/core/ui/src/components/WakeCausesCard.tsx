import { useEffect, useState } from 'react';
import { isActorSource } from '@spinwatch/shared';
import { api } from '../api';
import type { WakeCauses, AttributionSource } from '../api';
import { Link } from 'react-router';
import { Card } from './ui/Card';
import { causePath, processGroupPath, processPath } from './identity/route';
import { useStore, selectView } from '../store';
import { fmtTimestamp, useTimeFormat } from '../hooks/useTimeFormat';
import { fmtDur } from './timeline/lib/format';
import { RequestError } from './ui/RequestError';

// Tooltip text for the badge shown beside non-file wake causes.
const SOURCE_TITLE: Record<AttributionSource, string> = {
	file: 'Userspace file access',
	disk_read: 'Observed a ZFS read miss on this pool',
	txg_writer: 'Verified writing data in the ZFS transaction-group flush that reached the disk',
	txg_candidate: 'Wrote to this pool before the ZFS transaction-group flush that reached the disk; not verified in it',
	zfs: 'Detected from ZFS pool maintenance (scrub/resilver/trim)',
	txg: 'Detected from a ZFS transaction-group flush (file writes or a ZFS operation)',
	journal: 'Detected from host-daemon activity in the system journal',
};

const SOURCE_LABEL: Partial<Record<AttributionSource, string>> = {
	disk_read: 'READ MISS',
	txg_writer: 'TXG WRITER',
	txg_candidate: 'LIKELY WRITER',
};

// A wheel-zoom commits a window per step; wait for it to settle before asking.
const FETCH_DEBOUNCE_MS = 250;
// A window whose right edge rides the clock is re-asked at most this often.
const LIVE_REFRESH_MS = 60_000;
const FALLBACK_SPAN_MS = 24 * 3600 * 1000;

interface Loaded extends WakeCauses {
	label: string;
}

// Counts the wakes inside `group`'s visible timeline window, and lights a row's
// bars on that timeline while the cursor is on it.
export function WakeCausesCard({ group }: { group: string }) {
	const { hour12 } = useTimeFormat();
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
	const [attempt, setAttempt] = useState(0);

	useEffect(() => {
		const ctrl = new AbortController();
		const timer = setTimeout(() => {
			api
				.getWakeCauses({ from: Math.ceil(from / 1000), to: Math.floor(to / 1000) }, ctrl.signal)
				.then(causes => {
					if (ctrl.signal.aborted) return;
					setData({ ...causes, label });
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
	}, [from, to, label, attempt]);

	// A refetch can drop the hovered row without the pointer ever leaving it.
	useEffect(() => {
		const hovered = useStore.getState().causeHighlight[group];
		if (!hovered) return;
		const rows = data?.rows ?? [];
		if (!rows.some(r => r.process === hovered.process && r.source === hovered.source)) setCauseHighlight(group, null);
	}, [data, group, setCauseHighlight]);

	useEffect(() => () => setCauseHighlight(group, null), [group, setCauseHighlight]);

	const today = new Date().toDateString();
	const rows = data?.rows ?? null;
	const total = data?.total_wakes ?? 0;
	const attributed = data?.attributed_wakes ?? 0;
	const unattributed = total - attributed;

	return (
		<Card title="WAKE CAUSES" meta={data?.label ?? label} flush>
			{failed && (
				<RequestError retry={() => setAttempt(n => n + 1)} stale={rows !== null}>
					Could not load wake causes.
				</RequestError>
			)}
			{failed && rows === null ? null : rows === null ? (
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
							<th style={{ width: '24%' }} title="Share of all attributed wakes in this period">
								SHARE
							</th>
							<th style={{ width: '20%', textAlign: 'right', paddingRight: 14 }}>LAST WAKE</th>
						</tr>
					</thead>
					<tbody onPointerLeave={() => setCauseHighlight(group, null)}>
						{rows.map(row => {
							const share = (row.wakes / attributed) * 100;
							const lastWake = new Date(row.last_wake_at * 1000);
							const tooltip = lastWake.toLocaleString(undefined, {
								dateStyle: 'medium',
								timeStyle: 'long',
								hour12,
							});
							const wakeTime = fmtTimestamp(row.last_wake_at, hour12);
							const hiWake = row.wakes > 200;
							return (
								<tr
									key={`${row.process}${row.source}`}
									onPointerEnter={e => {
										// On touch, enter fires as a scroll starts and the highlight would stick.
										if (e.pointerType !== 'touch')
											setCauseHighlight(group, { process: row.process, source: row.source });
									}}
									onPointerLeave={() => setCauseHighlight(group, null)}
								>
									<td style={{ paddingLeft: 14 }}>
										{/* A cause is grouped by process name, so it opens that name's page (#573).
										    A non-file cause has no identity but has a page of its own
										    (#210); only a pre-#78 wake, which has neither, stays text. */}
										{row.identity_id === null ? (
											isActorSource(row.source) ? (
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
												to={row.group_name ? processGroupPath(row.group_name) : processPath(row.identity_id)}
												className="sw-linkish sw-mono"
												style={{ fontSize: 11, color: 'var(--fg-1)' }}
												title="Everything collected about this process"
											>
												{row.process}
											</Link>
										)}
										{row.source !== 'file' && (
											<span title={SOURCE_TITLE[row.source]} className="sw-wake-src">
												{SOURCE_LABEL[row.source] ?? row.source.toUpperCase()}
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
														width: share + '%',
														background: hiWake ? 'var(--warn)' : 'var(--accent-dim)',
													}}
												/>
											</div>
											<span className="sw-wake-pct">{share < 1 ? '<1' : Math.round(share)}%</span>
										</div>
									</td>
									<td className="sw-wake-last" style={{ textAlign: 'right', paddingRight: 14 }}>
										<time
											dateTime={lastWake.toISOString()}
											title={row.last_wake_pool ? `${row.last_wake_pool} · ${tooltip}` : tooltip}
										>
											{lastWake.toDateString() !== today && (
												<span>
													{lastWake.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
													<br />
												</span>
											)}
											{wakeTime}
										</time>
									</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			)}

			{total > 0 && (
				<div className="sw-wake-foot">
					<span>
						{total.toLocaleString()} pool {total === 1 ? 'wake' : 'wakes'}
					</span>
					{unattributed > 0 && <span>{unattributed.toLocaleString()} unattributed</span>}
				</div>
			)}
		</Card>
	);
}
