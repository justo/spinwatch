import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import type { DriveIo } from '@spinwatch/shared';
import { api } from '../../api';
import { useTimeFormat } from '../../hooks/useTimeFormat';
import { fmtDateTime, fmtDay, fmtDur } from '../timeline/lib/format';
import { type DriveRange, rangeLabel, rangeQuery } from './range';

const HOUR = 3600;
const BIN: Record<DriveRange, string> = { day: '3600', month: 'day', all: 'week' };
const CELL: Record<DriveRange, string> = { day: 'hour', month: 'day', all: 'week' };

// Share of a cell spent in IO, as one of five shades.
export function shade(active: number, span: number): number {
	const share = span > 0 ? active / span : 0;
	return share <= 0 ? 0 : share < 0.01 ? 1 : share < 0.05 ? 2 : share < 0.25 ? 3 : 4;
}

export function IoAttribution({
	diskId,
	pool,
	range,
	nowSec,
}: {
	diskId: number;
	pool: string | null;
	range: DriveRange;
	nowSec: number;
}) {
	const { hour12 } = useTimeFormat();
	const [io, setIo] = useState<DriveIo | null>(null);
	// Hourly steps: the rollup moves by the hour, so a per-minute refetch reads the same rows.
	const to = Math.ceil(nowSec / HOUR) * HOUR;

	useEffect(() => {
		const ctl = new AbortController();
		setIo(null);
		api
			.getDriveIo(diskId, { ...rangeQuery(range, to), bin: BIN[range] }, ctl.signal)
			// A response without the table's shape reads as nothing to show.
			.then(r =>
				setIo(Array.isArray(r?.processes) ? r : { pool: null, from: 0, to: 0, edges: [], processes: [], others: null }),
			)
			.catch(() => {});
		return () => ctl.abort();
	}, [diskId, range, to]);

	const cellLabel = (i: number) =>
		io ? (range === 'day' ? fmtDateTime(io.edges[i]! * 1000, hour12) : fmtDay(io.edges[i]! * 1000)) : '';

	return (
		<div className="sw-dd__section">
			<div className="sw-dd__section-head">
				<span className="eyebrow">IO attribution · {rangeLabel(range, io?.from ?? null)}</span>
				<span className="sw-fg-3">
					IO on pool {pool ?? '—'} by process, one cell per {CELL[range]}, and the wakes of this drive each caused
				</span>
			</div>
			{io === null ? (
				<p className="sw-dd__para sw-fg-3">Loading…</p>
			) : io.processes.length === 0 ? (
				<p className="sw-dd__para">No attributed IO in this range.</p>
			) : (
				<div className="sw-table-wrap">
					<table className="sw-table sw-table--stack sw-dd__procs">
						<thead>
							<tr>
								<th>Process</th>
								<th>Activity</th>
								<th className="sw-table__num">IO time</th>
								<th className="sw-table__num">Wakes caused</th>
								<th className="sw-table__num">Sessions</th>
								<th className="sw-table__num">Last seen</th>
							</tr>
						</thead>
						<tbody>
							{io.processes.map(p => (
								<tr key={p.key}>
									<td data-label="Process">
										{p.identity_id ? <Link to={`/processes/${p.identity_id}`}>{p.name}</Link> : p.name}
									</td>
									<td data-label="Activity">
										<span className="sw-dd__strip" aria-label={`${fmtDur(p.active_seconds * 1000)} of IO`}>
											{p.bins.map((sec, i) => (
												<span
													key={i}
													className={`sw-dd__strip-${shade(sec, io.edges[i + 1]! - io.edges[i]!)}`}
													title={`${cellLabel(i)} · ${fmtDur(sec * 1000)}`}
												/>
											))}
										</span>
									</td>
									<td className="sw-table__num sw-tnum" data-label="IO time">
										{fmtDur(p.active_seconds * 1000)}
									</td>
									<td className={`sw-table__num sw-tnum${p.wakes > 0 ? ' sw-dd__warm' : ''}`} data-label="Wakes caused">
										{p.wakes}
									</td>
									<td className="sw-table__num sw-tnum" data-label="Sessions">
										{p.sessions}
									</td>
									<td className="sw-table__num sw-fg-3" data-label="Last seen">
										{p.last_seen ? fmtDateTime(p.last_seen * 1000, hour12) : '—'}
									</td>
								</tr>
							))}
						</tbody>
					</table>
					{io.others && (
						<p className="sw-dd__para sw-fg-3">
							{io.others.processes} more process{io.others.processes === 1 ? '' : 'es'}:{' '}
							{fmtDur(io.others.active_seconds * 1000)} of IO, {io.others.wakes} wake{io.others.wakes === 1 ? '' : 's'}.
						</p>
					)}
				</div>
			)}
		</div>
	);
}
