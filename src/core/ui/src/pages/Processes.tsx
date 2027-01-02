import { useMemo } from 'react';
import { Link } from 'react-router';
import { containerIdentityLabel } from '@spinwatch/shared';
import { api, type ProcessGroupItem } from '../api';
import { processGroupPath } from '../components/identity/route';
import { useTimeFormat, fmtDatetime } from '../hooks/useTimeFormat';
import { RequestError } from '../components/ui/RequestError';
import { InvalidDates, RangeControls } from '../components/drives/RangeControls';
import { listWindow, rangeLabel } from '../components/drives/range';
import { useBrowserPref } from '../hooks/useBrowserPref';
import { useNow } from '../hooks/useNow';
import { useRangeParams } from '../hooks/useRangeParams';
import { useRequest } from '../hooks/useRequest';

// One row per listed name (#573); `app` and `program` read "N …" when members differ.
type Row = ProcessGroupItem & { app: string | null; program: string | null };

function summarise(values: string[], noun: string): string | null {
	const distinct = [...new Set(values)];
	if (distinct.length === 0) return null;
	return distinct.length === 1 ? distinct[0]! : `${distinct.length} ${noun}`;
}

type SortKey =
	| 'process'
	| 'program'
	| 'app'
	| 'wakes'
	| 'sessions'
	| 'reads'
	| 'writes'
	| 'pools'
	| 'first_seen'
	| 'last_seen';

interface Column {
	key: SortKey;
	label: string;
	num?: boolean;
	value: (r: Row) => string | number | null;
}

const COLUMNS: Column[] = [
	{ key: 'process', label: 'Process', value: r => r.name },
	{ key: 'program', label: 'Recognised as', value: r => r.program },
	{ key: 'app', label: 'App', value: r => r.app },
	{ key: 'wakes', label: 'Wakes', num: true, value: r => r.wakes },
	{ key: 'sessions', label: 'Events', num: true, value: r => r.sessions },
	{ key: 'reads', label: 'Reads', num: true, value: r => r.reads },
	{ key: 'writes', label: 'Writes', num: true, value: r => r.writes },
	{ key: 'pools', label: 'Pools', value: r => (r.pools.length ? r.pools.join(', ') : null) },
	{ key: 'first_seen', label: 'First seen', num: true, value: r => r.first_seen },
	{ key: 'last_seen', label: 'Last seen', num: true, value: r => r.last_seen },
];

type Sort = { key: SortKey; dir: 1 | -1 };

function parseSort(raw: unknown): Sort {
	const stored = raw as Partial<Sort> | null;
	const col = COLUMNS.find(c => c.key === stored?.key);
	return col ? { key: col.key, dir: stored?.dir === 1 ? 1 : -1 } : { key: 'wakes', dir: -1 };
}

// An empty cell sorts last in either direction, so "Recognised as" ascending starts with a name.
function compare(col: Column, dir: 1 | -1) {
	return (a: Row, b: Row): number => {
		const x = col.value(a);
		const y = col.value(b);
		if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
		const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
		return c * dir || b.wakes - a.wakes || a.name.localeCompare(b.name);
	};
}

const HI_WAKES = 200;

const toRow = (r: ProcessGroupItem): Row => ({
	...r,
	program: summarise(
		r.programs.map(p => p.label),
		'programs',
	),
	app: summarise(
		r.apps.flatMap(a => {
			const l = containerIdentityLabel({
				composeProject: a.compose_project,
				composeService: a.compose_service,
				containerName: a.container_name,
			});
			return l ? [l] : [];
		}),
		'apps',
	),
});

export default function Processes() {
	const { hour12 } = useTimeFormat();
	const params = useRangeParams('processes', Math.floor(useNow() / 1000));
	const { range, fixed, rangeKey, invalidDates, nowSec } = params;
	const ended = invalidDates || (fixed !== undefined && fixed.to <= nowSec);
	const [sort, setSort] = useBrowserPref('processes:sort', parseSort);

	const { data, error, retry, pending } = useRequest(
		signal =>
			invalidDates
				? Promise.resolve([])
				: api.listProcessGroups(listWindow(range, Math.floor(Date.now() / 1000), fixed), signal),
		{ key: rangeKey, interval: ended ? undefined : range === 'day' ? 60_000 : 600_000 },
	);
	const rows = useMemo(() => data?.map(toRow) ?? null, [data]);
	const rangeName = fixed?.label ?? (range === 'all' ? 'all retained history' : rangeLabel(range, null));

	const sorted = useMemo(() => {
		if (!rows) return null;
		const col = COLUMNS.find(c => c.key === sort.key)!;
		return [...rows].sort(compare(col, sort.dir));
	}, [rows, sort]);

	const maxWakes = rows?.reduce((m, r) => Math.max(m, r.wakes), 0) ?? 0;

	function sortBy(col: Column) {
		setSort(
			sort.key === col.key ? { key: col.key, dir: sort.dir === 1 ? -1 : 1 } : { key: col.key, dir: col.num ? -1 : 1 },
		);
	}

	if (invalidDates)
		return (
			<div>
				<RangeControls params={params} />
				<InvalidDates />
			</div>
		);

	return (
		<div>
			<RangeControls params={params} />
			<section className="sw-card">
				<header className="sw-card__head">
					<span className="eyebrow">Processes seen</span>
					{rows && (
						<span className="sw-card__meta">
							{rows.length} processes · {rangeName}
						</span>
					)}
				</header>
				{error && (
					<RequestError retry={retry} pending={pending} stale={!!rows}>
						Could not load processes: {error}
					</RequestError>
				)}
				{!sorted && error ? null : !sorted ? (
					<div className="loading">Loading…</div>
				) : sorted.length === 0 ? (
					<div className="sw-sysempty">
						{range === 'all' ? 'No processes seen yet.' : 'No processes seen in this range.'}
					</div>
				) : (
					<div className="sw-table-wrap">
						<table className="sw-table sw-table--stack sw-proc-table">
							<thead>
								<tr>
									{COLUMNS.map(col => {
										const active = sort.key === col.key;
										return (
											<th
												key={col.key}
												className={col.num ? 'sw-table__num' : undefined}
												aria-sort={active ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined}
											>
												<button
													type="button"
													className={'sw-sort' + (active ? ' is-active' : '')}
													onClick={() => sortBy(col)}
												>
													{col.label}
													<span className="sw-sort__arrow" aria-hidden>
														{active ? (sort.dir === 1 ? '▲' : '▼') : ''}
													</span>
												</button>
											</th>
										);
									})}
								</tr>
							</thead>
							<tbody>
								{sorted.map(r => {
									const barW = maxWakes > 0 ? Math.round((r.wakes / maxWakes) * 100) : 0;
									const hi = r.wakes > HI_WAKES;
									return (
										<tr key={r.name}>
											<td data-label="Process">
												<Link
													to={processGroupPath(r.name)}
													className="sw-linkish sw-mono"
													style={{ color: 'var(--fg-0)' }}
													title={
														r.raw_processes.some(p => p !== r.name)
															? `Captured as ${r.raw_processes.join(', ')}`
															: undefined
													}
												>
													{r.name}
												</Link>
												{r.members > 1 && (
													<span className="sw-proc-members sw-mono" title={`${r.members} processes under this name`}>
														×{r.members}
													</span>
												)}
											</td>
											<td data-label="Recognised as" className={r.program ? undefined : 'sw-fg-3'}>
												{r.program ?? '—'}
											</td>
											<td data-label="App" className={r.app ? undefined : 'sw-fg-3'}>
												{r.app ?? '—'}
											</td>
											<td data-label="Wakes" className="sw-table__num">
												<div className="sw-proc-wakes">
													<div className="sw-wake-bar-track">
														<div
															className="sw-wake-bar-fill"
															style={{ width: barW + '%', background: hi ? 'var(--warn)' : 'var(--accent-dim)' }}
														/>
													</div>
													<span className={'sw-tnum' + (hi ? ' sw-num--warn' : '')}>{r.wakes.toLocaleString()}</span>
												</div>
											</td>
											<td data-label="Events" className="sw-table__num sw-mono">
												{r.sessions.toLocaleString()}
											</td>
											<td data-label="Reads" className="sw-table__num sw-mono">
												{r.reads.toLocaleString()}
											</td>
											<td data-label="Writes" className="sw-table__num sw-mono">
												{r.writes.toLocaleString()}
											</td>
											<td data-label="Pools" className={r.pools.length ? 'sw-mono' : 'sw-fg-3'}>
												{r.pools.length ? r.pools.join(', ') : '—'}
											</td>
											<td data-label="First seen" className="sw-table__num sw-mono">
												{fmtDatetime(r.first_seen, hour12)}
											</td>
											<td data-label="Last seen" className="sw-table__num sw-mono">
												{fmtDatetime(r.last_seen, hour12)}
											</td>
										</tr>
									);
								})}
							</tbody>
						</table>
					</div>
				)}
			</section>
		</div>
	);
}
