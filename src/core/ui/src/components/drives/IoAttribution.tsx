import { useCallback } from 'react';
import { Link } from 'react-router';
import type { DriveIo } from '@spinwatch/shared';
import { api } from '../../api';
import { useTimeFormat } from '../../hooks/useTimeFormat';
import { fmtDateTime, fmtDay, fmtDur } from '../timeline/lib/format';
import { type DriveRange, rangeLabel, rangeQuery } from './range';
import { RequestError } from '../ui/RequestError';
import { useRequest } from '../../hooks/useRequest';

const BIN: Record<DriveRange, string> = { day: '3600', month: 'day', year: 'week', all: 'week' };
const CELL: Record<DriveRange, string> = { day: 'hour', month: 'day', year: 'week', all: 'week' };
const MEASURE_NOTE: Partial<Record<NonNullable<DriveIo['activity_measure']>, string>> = {
	mixed: 'This range mixes file-event span estimates from before the capture change with eBPF active seconds.',
	file_events: 'Activity in this range is a file-event span estimate, an older measure than eBPF active seconds.',
};

// Shade each cell by its estimated activity share.
export function shade(active: number, span: number): number {
	const share = span > 0 ? active / span : 0;
	return share <= 0 ? 0 : share < 0.01 ? 1 : share < 0.05 ? 2 : share < 0.25 ? 3 : 4;
}

export function IoAttribution({ diskId, range, nowSec }: { diskId: number; range: DriveRange; nowSec: number }) {
	const { hour12 } = useTimeFormat();
	const read = useCallback(
		async (signal: AbortSignal) => {
			const result = await api.getDriveIo(diskId, { ...rangeQuery(range, nowSec), bin: BIN[range] }, signal);
			if (!Array.isArray(result?.processes)) throw new Error('Unexpected IO attribution response.');
			return result;
		},
		[diskId, range, nowSec],
	);
	const {
		data: io,
		error,
		retry,
		pending,
	} = useRequest(read, {
		key: [diskId, range].join(':'),
		revision: nowSec,
	});

	const cellLabel = (i: number) =>
		io ? (range === 'day' ? fmtDateTime(io.edges[i]! * 1000, hour12) : fmtDay(io.edges[i]! * 1000)) : '';

	return (
		<div className="sw-dd__section">
			<div className="sw-dd__section-head">
				<span className="eyebrow">Pool activity · {rangeLabel(range, io?.from ?? null)}</span>
				<span className="sw-fg-3">
					Activity by {CELL[range]}, as each capture recorded it. Wake counts are for this drive.
				</span>
			</div>
			{error && (
				<RequestError retry={retry} pending={pending} stale={!!io}>
					IO attribution could not be loaded.
				</RequestError>
			)}
			{!io && error ? null : !io ? (
				<p className="sw-dd__para sw-fg-3">Loading…</p>
			) : io.processes.length === 0 ? (
				<p className="sw-dd__para">No pool activity or wakes recorded in this range.</p>
			) : (
				<div className="sw-table-wrap">
					<table className="sw-table sw-table--stack sw-dd__procs">
						<thead>
							<tr>
								<th>Process</th>
								<th>Activity</th>
								<th className="sw-table__num">Est. activity</th>
								<th className="sw-table__num">Wakes</th>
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
										<span
											className="sw-dd__strip"
											aria-label={`${fmtDur(p.active_seconds * 1000)} of estimated pool activity`}
										>
											{p.bins.map((sec, i) => (
												<span
													key={i}
													className={`sw-dd__strip-${shade(sec, io.edges[i + 1]! - io.edges[i]!)}`}
													title={`${cellLabel(i)} · ${fmtDur(sec * 1000)}`}
												/>
											))}
										</span>
									</td>
									<td className="sw-table__num sw-tnum" data-label="Est. activity">
										{fmtDur(p.active_seconds * 1000)}
									</td>
									<td className={`sw-table__num sw-tnum${p.wakes > 0 ? ' sw-dd__warm' : ''}`} data-label="Wakes">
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
					{io.activity_measure && MEASURE_NOTE[io.activity_measure] && (
						<p className="sw-dd__para sw-fg-3">{MEASURE_NOTE[io.activity_measure]}</p>
					)}
					{io.others && (
						<p className="sw-dd__para sw-fg-3">
							{io.others.processes} more process{io.others.processes === 1 ? '' : 'es'}:{' '}
							{fmtDur(io.others.active_seconds * 1000)} estimated activity, {io.others.wakes} wake
							{io.others.wakes === 1 ? '' : 's'}.
						</p>
					)}
				</div>
			)}
		</div>
	);
}
