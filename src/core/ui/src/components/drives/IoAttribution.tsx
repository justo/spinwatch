import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../../api';
import type { ActivityItemDTO, WakeEvent } from '../../api';
import { useTimeFormat } from '../../hooks/useTimeFormat';
import { fmtDateTime, fmtDur } from '../timeline/lib/format';

const DAY = 86_400;
const DAYS = 7;
const MAX_ROWS = 10;

export type ProcessRow = {
	name: string;
	identityId: number | null;
	days: number[]; // active seconds per day, oldest first
	activeSeconds: number;
	sessions: number;
	wakes: number;
	lastSeen: number;
};

function span(it: ActivityItemDTO): { name: string; from: number; to: number; id: number | null; session: boolean } {
	if (it.type === 'session')
		return { name: it.process_name, from: it.started_at, to: it.ended_at, id: it.identity_id, session: true };
	if (it.type === 'wake')
		return { name: it.process_name, from: it.first_event_at, to: it.last_event_at, id: it.identity_id, session: false };
	return { name: `ZFS ${it.kind}`, from: it.started_at, to: it.ended_at ?? it.started_at, id: null, session: true };
}

// One row per process: IO on the pool over the last 7 days, wakes of this drive it caused.
export function processRows(activity: ActivityItemDTO[], wakes: WakeEvent[], from: number): ProcessRow[] {
	const rows = new Map<string, ProcessRow>();
	const row = (name: string) => {
		let r = rows.get(name);
		if (!r) {
			r = {
				name,
				identityId: null,
				days: new Array(DAYS).fill(0),
				activeSeconds: 0,
				sessions: 0,
				wakes: 0,
				lastSeen: 0,
			};
			rows.set(name, r);
		}
		return r;
	};
	for (const it of activity) {
		const s = span(it);
		const r = row(s.name);
		r.identityId ??= s.id;
		if (s.session) r.sessions++;
		r.lastSeen = Math.max(r.lastSeen, s.to);
		for (let d = 0; d < DAYS; d++) {
			const a = Math.max(s.from, from + d * DAY);
			const b = Math.min(Math.max(s.to, s.from + 1), from + (d + 1) * DAY);
			if (b > a) r.days[d]! += b - a;
		}
		r.activeSeconds += Math.max(0, Math.min(s.to, from + DAYS * DAY) - Math.max(s.from, from));
	}
	for (const w of wakes) {
		const r = row(w.waker_process ?? 'unattributed');
		r.identityId ??= w.identity_id;
		r.wakes++;
		r.lastSeen = Math.max(r.lastSeen, w.woken_at);
	}
	return [...rows.values()]
		.sort((a, b) => b.wakes - a.wakes || b.activeSeconds - a.activeSeconds || a.name.localeCompare(b.name))
		.slice(0, MAX_ROWS);
}

const level = (sec: number) => (sec <= 0 ? 0 : sec < 600 ? 1 : sec < 3600 ? 2 : sec < 6 * 3600 ? 3 : 4);

export function IoAttribution({ diskId, pool, nowSec }: { diskId: number; pool: string | null; nowSec: number }) {
	const { hour12 } = useTimeFormat();
	const [rows, setRows] = useState<ProcessRow[] | null>(null);
	// Hourly steps: a 7-day pool scan per refresh tick would be wasted work.
	const to = Math.ceil(nowSec / 3600) * 3600;
	const from = to - DAYS * DAY;

	useEffect(() => {
		const ctl = new AbortController();
		setRows(null);
		Promise.all([
			pool ? api.getActivity({ pool, from, to }, ctl.signal) : Promise.resolve([]),
			api.getEvents({ disk_id: diskId, from, to, limit: 2000 }, ctl.signal),
		])
			.then(([activity, wakes]) => setRows(processRows(activity, wakes, from)))
			.catch(() => {});
		return () => ctl.abort();
	}, [diskId, pool, from, to]);

	return (
		<div className="sw-dd__section">
			<div className="sw-dd__section-head">
				<span className="eyebrow">IO attribution · last 7 days</span>
				<span className="sw-fg-3">IO on pool {pool ?? '—'} by process, and the wakes of this drive each caused</span>
			</div>
			{rows === null ? (
				<p className="sw-dd__para sw-fg-3">Loading…</p>
			) : rows.length === 0 ? (
				<p className="sw-dd__para">No attributed IO in the last 7 days.</p>
			) : (
				<div className="sw-table-wrap">
					<table className="sw-table sw-table--stack sw-dd__procs">
						<thead>
							<tr>
								<th>Process</th>
								<th>Activity, 7 days</th>
								<th className="sw-table__num">Wakes caused</th>
								<th className="sw-table__num">Sessions</th>
								<th className="sw-table__num">Last seen</th>
							</tr>
						</thead>
						<tbody>
							{rows.map(r => (
								<tr key={r.name}>
									<td data-label="Process">
										{r.identityId ? <Link to={`/processes/${r.identityId}`}>{r.name}</Link> : r.name}
									</td>
									<td data-label="Activity, 7 days">
										<span className="sw-dd__strip" title={`${fmtDur(r.activeSeconds * 1000)} of IO in 7 days`}>
											{r.days.map((sec, i) => (
												<span key={i} className={`sw-dd__strip-${level(sec)}`} />
											))}
										</span>
									</td>
									<td className={`sw-table__num sw-tnum${r.wakes > 0 ? ' sw-dd__warm' : ''}`} data-label="Wakes caused">
										{r.wakes}
									</td>
									<td className="sw-table__num sw-tnum" data-label="Sessions">
										{r.sessions}
									</td>
									<td className="sw-table__num sw-fg-3" data-label="Last seen">
										{r.lastSeen ? fmtDateTime(r.lastSeen * 1000, hour12) : '—'}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</div>
	);
}
