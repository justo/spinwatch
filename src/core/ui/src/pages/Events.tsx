import {
	type Dispatch,
	Fragment,
	type ReactNode,
	type SetStateAction,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react';
import { api } from '../api';
import type { WakeEvent, WakeAttribution, WakeTie, AttributionSource, ScheduledMatchDTO } from '../api';
import { scheduledLabel, containerIdentityLabel, isActorSource, isTxgWriterSource } from '@spinwatch/shared';
import { useTimeFormat, fmtDatetime } from '../hooks/useTimeFormat';
import { Link } from 'react-router';
import { useStore } from '../store';
import { causePath, processPath } from '../components/identity/route';
import { wakeDetail } from '../components/wakeDetail';
import { ClockIcon } from '../components/ui/ClockIcon';
import { SmbClients, isSmbdAttribution } from '../components/SmbClients';
import { ActionError, RequestError } from '../components/ui/RequestError';
import { InvalidDates, RangeControls } from '../components/drives/RangeControls';
import { type DriveRange, listWindow, type PowerWindow } from '../components/drives/range';
import { useNow } from '../hooks/useNow';
import { useRangeParams } from '../hooks/useRangeParams';

// Both row shapes carry the container fields under the same snake_case names;
// this is the adapter to the shared label helper (#172). The full container
// name stays as the cell's title, since that is what matches `docker ps`.
function containerFields(r: {
	container_name: string | null;
	compose_project: string | null;
	compose_service: string | null;
}) {
	return {
		containerName: r.container_name,
		composeProject: r.compose_project,
		composeService: r.compose_service,
	};
}

// Every wake source gets a badge naming the evidence behind the cause.
const SOURCE_BADGE: Record<AttributionSource, { label: string; title: string }> = {
	disk_read: {
		label: 'READER',
		title: 'Observed a ZFS read miss on this pool',
	},
	txg_writer: {
		label: 'WRITER',
		title: 'This process wrote to the ZFS flush that woke the disk. Others may have too.',
	},
	txg_candidate: {
		label: 'WRITER',
		title: 'SpinWatch matched this process to the wake by its activity on the pool',
	},
	zfs: {
		label: 'ZFS',
		title: 'ZFS recorded a pool operation',
	},
	txg: {
		label: 'TXG',
		title: 'ZFS flushed pending changes to disk',
	},
	journal: {
		label: 'JOURNAL',
		title: 'SpinWatch found this activity in the system journal',
	},
};

function SourceBadge({ source }: { source: AttributionSource }) {
	const badge = SOURCE_BADGE[source];
	return (
		<span
			title={badge.title}
			style={{
				marginLeft: 6,
				padding: '0 6px',
				borderRadius: 4,
				fontSize: 10,
				background: 'color-mix(in oklab, var(--tier-low-power) 22%, var(--ink-2))',
				border: '1px solid color-mix(in oklab, var(--tier-low-power) 45%, transparent)',
				color: 'var(--tier-asleep-ink)',
				verticalAlign: 'middle',
			}}
		>
			{badge.label}
		</span>
	);
}

// A process name that opens the identity detail panel (#171).
//
// Identity-less rows — non-file causes, and anything recorded before #78 — fall
// back to plain text rather than a control that would do nothing. A dead click
// is worse than an obviously inert label.
function ProcessLink({
	identityId,
	source,
	name,
	children,
}: {
	identityId: number | null;
	// A non-file cause has no identity but has a page of its own (#210), keyed by
	// what it was recorded as. Only a row with neither stays inert text.
	source?: AttributionSource | null;
	name?: string | null;
	children: ReactNode;
}) {
	const to =
		identityId != null
			? processPath(identityId)
			: source && !isActorSource(source) && name
				? causePath(source, name)
				: null;
	if (to === null) return <>{children}</>;
	return (
		<Link
			to={to}
			className="sw-linkish"
			title="Everything collected about this cause"
			// The parent row toggles its attributions on click; following the link
			// must not also collapse the row the user is reading.
			onClick={e => e.stopPropagation()}
		>
			{children}
		</Link>
	);
}

// The scheduled task this cause started on (#236): it began when the task was
// due, which is a match, not confirmation the task ran.
function ScheduledLine({ m }: { m: ScheduledMatchDTO | null | undefined }) {
	if (!m) return null;
	return (
		<div
			data-testid="scheduled-line"
			title={
				m.running
					? 'TrueNAS recorded this job running at the time of the activity'
					: 'Started when this TrueNAS task was scheduled to run'
			}
			style={{ color: 'var(--tier-scheduled)', fontSize: 11, display: 'flex', alignItems: 'center', gap: 4 }}
		>
			<ClockIcon size={10} />
			<span>{scheduledLabel(m)}</span>
			<span style={{ color: 'var(--color-muted)' }}>· {m.schedule}</span>
		</div>
	);
}

const NOTE_STYLE = { color: 'var(--color-muted)', fontSize: 11 } as const;

function TiedLine({ source, ties }: { source: WakeEvent['attribution_source']; ties: WakeTie[] | undefined }) {
	if (!ties || ties.length === 0) return null;
	const writers = isTxgWriterSource(source) && ties.every(t => isTxgWriterSource(t.source));
	return (
		<div
			data-testid="tied-line"
			title={writers ? 'Other writers on this wake' : 'These operations overlapped the wake window'}
			style={NOTE_STYLE}
		>
			{writers ? 'Also wrote · ' : 'or '}
			{ties.map((t, i) => (
				<Fragment key={`${t.source}:${t.identity_id}:${t.process_name}`}>
					{i > 0 && ', '}
					<ProcessLink identityId={t.identity_id} source={t.source} name={t.process_name}>
						{t.process_name}
					</ProcessLink>
					<SourceBadge source={t.source} />
				</Fragment>
			))}
		</div>
	);
}

function WakeContext({ cause }: { cause: NonNullable<WakeEvent['possible_cause']> }) {
	return (
		<div data-testid="possible-cause" style={{ whiteSpace: 'normal', overflowWrap: 'anywhere', maxWidth: 460 }}>
			{cause.schedule_only ? (
				<>Scheduled · {cause.name}</>
			) : (
				<ProcessLink identityId={null} source={cause.source} name={cause.name}>
					{cause.name}
				</ProcessLink>
			)}
			<div style={NOTE_STYLE}>{cause.detail}</div>
		</div>
	);
}

function AttrRow({ a, smbWake, timedFlush }: { a: WakeAttribution; smbWake: WakeEvent | null; timedFlush: boolean }) {
	// An activity first seen after spin-up may be a response to it.
	const after = !a.is_primary && (a.source === 'journal' || a.source === 'zfs') && a.confidence === 'low';
	return (
		<tr className="sw-attr-row" style={{ background: 'var(--ink-2)' }}>
			<td className="sw-attr-row__lead" style={{ fontSize: 12 }} colSpan={2}>
				<ProcessLink identityId={a.identity_id} source={a.source} name={a.process_name}>
					{a.process_name}
				</ProcessLink>
				<SourceBadge source={a.source} />
				{a.pid ? <span style={{ color: 'var(--color-muted)', marginLeft: 4 }}>pid={a.pid}</span> : null}
				{/* The miniature version of what the panel now does properly: this hint
				    stays a hint and points into the panel rather than growing (#171). */}
				{a.enrichment_source && a.raw_process_name && a.raw_process_name !== a.process_name && (
					<span
						title={`Enriched from ${a.enrichment_source}`}
						style={{ color: 'var(--color-muted)', marginLeft: 6, fontSize: 11 }}
					>
						← {a.raw_process_name}
					</span>
				)}
				{after ? (
					<div style={NOTE_STYLE}>First seen after wake</div>
				) : (
					a.relation && (
						<div data-testid={`relation-${a.relation}`} style={NOTE_STYLE}>
							{a.relation === 'flush'
								? 'ZFS flushed the pool'
								: isTxgWriterSource(a.source)
									? 'Also wrote'
									: 'Also active at wake'}
						</div>
					)
				)}
				<ScheduledLine m={a.scheduled} />
				{a.dataset && <div style={{ color: 'var(--color-muted)', fontSize: 11 }}>{a.dataset}</div>}
				{a.detail && (
					<div className="sw-mono" style={{ color: 'var(--color-muted)', fontSize: 11, marginTop: 2 }}>
						{wakeDetail(a.detail, timedFlush && a.relation === 'flush')}
					</div>
				)}
				{smbWake && (
					<SmbClients eventId={smbWake.id} wokenAt={smbWake.woken_at} verifiedWriter={a.source === 'txg_writer'} />
				)}
			</td>
			<td style={{ fontSize: 12 }} data-label="Container" title={a.container_name ?? undefined}>
				{containerIdentityLabel(containerFields(a)) ?? <span style={{ color: 'var(--color-muted)' }}>—</span>}
				{a.container_image && (
					<div className="sw-mono" style={{ color: 'var(--color-muted)', fontSize: 11 }}>
						{a.container_image}
					</div>
				)}
			</td>
			<td style={{ fontSize: 12, color: 'var(--color-muted)' }} data-label="Container ID">
				{a.container_id ? a.container_id.slice(0, 12) : '—'}
			</td>
			<td style={{ fontSize: 12 }} data-label="Pool">
				{a.pool ?? '—'}
			</td>
			<td style={{ fontSize: 12 }} data-label="Count">
				<CauseCount source={a.source} read={a.read_count} write={a.write_count} />
			</td>
		</tr>
	);
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// Each source counts something different; the cell names it rather than sharing one header unit.
function CauseCount({ source, read, write }: { source: string; read: number; write: number }) {
	if (source === 'txg_writer')
		return <span title="Times ZFS recorded this writer at commit">{plural(write, 'commit', 'commits')}</span>;
	if (source === 'disk_read')
		return <span title="Reads that missed ARC and went to the pool">{plural(read, 'read miss', 'read misses')}</span>;
	if (source === 'txg_candidate')
		return <span title="File-system write calls in the wake window">{plural(write, 'write call', 'write calls')}</span>;
	if (read === 0 && write === 0) return <>—</>;
	return (
		<span title="Reads and writes recorded with this cause">
			{read > 0 && `${read}r`}
			{read > 0 && write > 0 && ' · '}
			{write > 0 && `${write}w`}
		</span>
	);
}

const PAGE_SIZE = 100;

const newestFirst = (a: WakeEvent, b: WakeEvent) => b.woken_at - a.woken_at || b.id - a.id;

function PoolFilter({
	pools,
	value,
	onChange,
}: {
	pools: string[];
	value: string | null;
	onChange: (pool: string | null) => void;
}) {
	const options = [{ key: null, label: 'All' }, ...pools.map(p => ({ key: p, label: p }))];
	return (
		<div className="sw-dset-seg" role="radiogroup" aria-label="Filter by pool">
			{options.map(o => (
				<button
					key={o.key ?? 'all'}
					type="button"
					role="radio"
					aria-checked={value === o.key}
					className={'sw-dset-seg-btn' + (value === o.key ? ' is-on' : '')}
					onClick={() => onChange(o.key)}
				>
					{o.label}
				</button>
			))}
		</div>
	);
}

export default function Events() {
	const params = useRangeParams('events', Math.floor(useNow() / 1000));
	const [pool, setPool] = useState<string | null>(null);
	const [knownPools, setKnownPools] = useState<string[]>([]);
	return (
		<div>
			<RangeControls params={params} />
			{params.invalidDates ? (
				<InvalidDates />
			) : (
				<EventList
					key={params.rangeKey}
					range={params.range}
					fixed={params.fixed}
					pool={pool}
					setPool={setPool}
					knownPools={knownPools}
					setKnownPools={setKnownPools}
				/>
			)}
		</div>
	);
}

// Remounted for each range: everything it holds, in-flight pages included, belongs to one.
function EventList({
	range,
	fixed,
	pool,
	setPool,
	knownPools,
	setKnownPools,
}: {
	range: DriveRange;
	fixed: PowerWindow | undefined;
	pool: string | null;
	setPool: (pool: string | null) => void;
	knownPools: string[];
	setKnownPools: Dispatch<SetStateAction<string[]>>;
}) {
	const { hour12 } = useTimeFormat();
	const drives = useStore(s => s.drives);
	const [events, setEvents] = useState<WakeEvent[]>([]);
	const [loading, setLoading] = useState(true);
	const [loaded, setLoaded] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const poolRef = useRef(pool);
	// Bumped on every filter change: a response from before it belongs to a list that is gone,
	// even when the filter has since come back to the same value.
	const generation = useRef(0);
	// The server's cursor for the deepest page loaded; a row that arrived by SSE says nothing about it.
	const nextCursor = useRef<string | null>(null);
	const [hasMore, setHasMore] = useState(false);
	const [loadingMore, setLoadingMore] = useState(false);
	const [moreError, setMoreError] = useState<string | null>(null);
	// The first page decides whether more exist; later refreshes of it must not
	// reset that after the operator has paged further down.
	const sizedHistory = useRef(false);
	const [expanded, setExpanded] = useState<Set<number>>(new Set());
	const [attrErrors, setAttrErrors] = useState<Record<number, boolean>>({});
	const [attrCache, setAttrCache] = useState<Record<number, WakeAttribution[]>>({});

	const windowNow = useCallback(() => listWindow(range, Math.floor(Date.now() / 1000), fixed), [range, fixed]);
	// The API's `to` is inclusive.
	const pageWindow = useCallback(() => {
		const { from, to } = windowNow();
		return { ...(from !== undefined && { from }), ...(to !== undefined && { to: to - 1 }) };
	}, [windowNow]);

	// One fetch at a time: a burst of wakes in one tick collapses into a single follow-up.
	const inFlight = useRef<Promise<void> | null>(null);
	const again = useRef(false);
	const load = useCallback((): Promise<void> => {
		if (inFlight.current) {
			again.current = true;
			return inFlight.current;
		}
		const run = async () => {
			do {
				again.current = false;
				try {
					const asked = poolRef.current;
					const gen = generation.current;
					const within = pageWindow();
					const { events: e, nextCursor: next } = await api.getEventsPage({
						limit: PAGE_SIZE,
						...within,
						...(asked ? { pool: asked } : {}),
					});
					if (gen !== generation.current) {
						again.current = true;
						continue;
					}
					const { from = 0 } = within;
					setEvents(prev =>
						[...prev.filter(w => w.woken_at >= from && !e.some(x => x.id === w.id)), ...e].sort(newestFirst),
					);
					if (!sizedHistory.current) {
						sizedHistory.current = true;
						nextCursor.current = next;
						setHasMore(next !== null);
					}
					setLoadError(null);
					setLoaded(true);
				} catch (err) {
					setLoadError(err instanceof Error ? err.message : String(err));
				}
			} while (again.current);
			inFlight.current = null;
		};
		inFlight.current = run();
		return inFlight.current;
	}, [pageWindow]);

	useEffect(() => {
		load().finally(() => setLoading(false));
	}, [load]);

	function choosePool(next: string | null) {
		if (next === poolRef.current) return;
		poolRef.current = next;
		generation.current++;
		sizedHistory.current = false;
		nextCursor.current = null;
		setLoadingMore(false);
		setPool(next);
		setEvents([]);
		setHasMore(false);
		setMoreError(null);
		setLoading(true);
		load().finally(() => setLoading(false));
	}

	async function loadMore() {
		const before = nextCursor.current;
		if (!before || loadingMore) return;
		const asked = poolRef.current;
		const gen = generation.current;
		setLoadingMore(true);
		setMoreError(null);
		try {
			const { events: e, nextCursor: next } = await api.getEventsPage({
				limit: PAGE_SIZE,
				before,
				...pageWindow(),
				...(asked ? { pool: asked } : {}),
			});
			if (gen !== generation.current) return;
			setEvents(prev => [...prev.filter(w => !e.some(x => x.id === w.id)), ...e].sort(newestFirst));
			nextCursor.current = next;
			setHasMore(next !== null);
		} catch (err) {
			if (gen === generation.current) setMoreError(err instanceof Error ? err.message : String(err));
		} finally {
			if (gen === generation.current) setLoadingMore(false);
		}
	}

	// Pools the filter offers: those the drives sit in plus any a loaded wake names,
	// kept as they were found so a pool with no wakes yet is still a choice.
	const poolChoices = useMemo(() => {
		const found = [...Object.values(drives).map(d => d.pool), ...events.map(e => e.pool), pool].filter(
			(p): p is string => !!p,
		);
		return [...new Set([...knownPools, ...found])].sort();
	}, [drives, events, pool, knownPools]);
	useEffect(() => {
		setKnownPools(prev => (prev.length === poolChoices.length ? prev : poolChoices));
	}, [poolChoices, setKnownPools]);

	// Successive corrections re-read one wake's rows; only the newest answer may land.
	const attrAsked = useRef(new Map<number, number>());
	const loadAttributions = useCallback(async (id: number) => {
		const asked = (attrAsked.current.get(id) ?? 0) + 1;
		attrAsked.current.set(id, asked);
		setAttrErrors(prev => ({ ...prev, [id]: false }));
		try {
			const rows = await api.getEventAttributions(id);
			if (attrAsked.current.get(id) !== asked) return;
			setAttrCache(prev => ({ ...prev, [id]: rows }));
		} catch {
			if (attrAsked.current.get(id) === asked) setAttrErrors(prev => ({ ...prev, [id]: true }));
		}
	}, []);

	// Subscribe directly so two corrections in a single render both reach older pages.
	// Refresh the first page for the process link and schedule omitted from a new wake.
	useEffect(
		() =>
			useStore.subscribe((state, prev) => {
				const wake = state.latestWakeEvent;
				if (!wake || wake === prev.latestWakeEvent || (poolRef.current && wake.pool !== poolRef.current)) return;
				const { from = 0, to = Infinity } = windowNow();
				if (wake.woken_at < from || wake.woken_at >= to) return;
				if (wake.attribution_updated && attrAsked.current.has(wake.id)) void loadAttributions(wake.id);
				setEvents(rows => {
					if (!rows.some(w => w.id === wake.id)) return [wake, ...rows].sort(newestFirst);
					if (!wake.attribution_updated) return rows;
					return rows.map(w => (w.id === wake.id ? wake : w));
				});
				void load();
			}),
		[load, loadAttributions, windowNow],
	);

	function toggle(id: number) {
		setExpanded(prev => {
			const next = new Set(prev);
			if (next.has(id)) {
				next.delete(id);
			} else {
				next.add(id);
			}
			return next;
		});
		if (!expanded.has(id) && !attrCache[id]) void loadAttributions(id);
	}

	return (
		<div>
			<section className="sw-card">
				<header className="sw-card__head">
					<span className="eyebrow">Wake events</span>
					{(poolChoices.length > 1 || pool) && <PoolFilter pools={poolChoices} value={pool} onChange={choosePool} />}
					<span className="sw-card__meta">
						{events.length}
						{hasMore ? '+' : ''} events
					</span>
				</header>
				{loadError && (
					<RequestError retry={() => void load()} stale={loaded || events.length > 0}>
						Could not load wake events: {loadError}
					</RequestError>
				)}
				{loading ? (
					<div className="loading">Loading…</div>
				) : events.length === 0 && loadError ? null : events.length === 0 ? (
					<div className="events-empty">
						<p>
							{range === 'all'
								? pool
									? `No wake events recorded for ${pool}.`
									: 'No wake events recorded yet.'
								: `No wake events${pool ? ` for ${pool}` : ''} in this range.`}
						</p>
					</div>
				) : (
					<div className="sw-table-wrap">
						<table className="sw-table sw-table--stack">
							<thead>
								<tr>
									<th>Time</th>
									<th>Drive</th>
									<th>Waker / Container</th>
									<th>Container ID</th>
									<th>Pool</th>
									<th>Details</th>
								</tr>
							</thead>
							<tbody>
								{events.map(e => {
									const isOpen = expanded.has(e.id);
									const attrs = attrCache[e.id];
									const cause = e.possible_cause;
									return (
										<Fragment key={e.id}>
											<tr
												onClick={() => toggle(e.id)}
												onKeyDown={k => {
													if (k.target !== k.currentTarget || (k.key !== 'Enter' && k.key !== ' ')) return;
													k.preventDefault();
													toggle(e.id);
												}}
												tabIndex={0}
												aria-expanded={isOpen}
												style={{ cursor: 'pointer', userSelect: 'none' }}
												title="Click to expand all attributions"
											>
												<td className="sw-mono" style={{ fontSize: 12 }} data-label="Time">
													{fmtDatetime(e.woken_at, hour12)}
												</td>
												<td data-label="Drive" title={e.disks.map(d => d.label ?? d.device).join(', ')}>
													{e.disks.length === 0 ? (
														<span style={{ color: 'var(--color-muted)' }}>—</span>
													) : e.disks.length === 1 ? (
														(e.disks[0]!.label ?? e.disks[0]!.device)
													) : (
														`${e.disks.length} drives`
													)}
												</td>
												<td className="sw-mono" style={{ fontSize: 12 }} data-label="Waker">
													{cause && !cause.schedule_only && <WakeContext cause={cause} />}
													{containerIdentityLabel(containerFields(e)) ? (
														<>
															<ProcessLink
																identityId={e.identity_id}
																source={e.attribution_source}
																name={e.waker_process}
															>
																<span style={{ color: 'var(--color-muted)' }}>{e.waker_process}</span>
															</ProcessLink>{' '}
															·{' '}
															<span title={e.container_name ?? undefined}>
																{containerIdentityLabel(containerFields(e))}
															</span>
														</>
													) : e.waker_process ? (
														<ProcessLink
															identityId={e.identity_id}
															source={e.attribution_source}
															name={e.waker_process}
														>
															{e.waker_process}
														</ProcessLink>
													) : cause && !cause.schedule_only ? null : (
														<span style={{ color: 'var(--color-muted)' }}>
															{e.attribution_status === 'unavailable'
																? 'Attribution unavailable'
																: e.attribution_status === 'unresolved'
																	? 'Cause unresolved'
																	: '—'}
														</span>
													)}
													{e.attribution_source && <SourceBadge source={e.attribution_source} />}
													<TiedLine source={e.attribution_source} ties={e.waker_ties} />
													<ScheduledLine m={e.scheduled} />
													{cause?.schedule_only && !e.scheduled && <WakeContext cause={cause} />}
												</td>
												<td
													className="sw-mono"
													style={{ fontSize: 12, color: 'var(--color-muted)' }}
													data-label="Container ID"
												>
													{e.container_id ? e.container_id.slice(0, 12) : '—'}
												</td>
												<td data-label="Pool">
													<span className="sw-pool-tag">{e.pool || '—'}</span>
												</td>
												<td data-label="Details">
													<span style={{ color: 'var(--color-muted)', fontSize: 11 }}>{isOpen ? '▲' : '▼'}</span>
												</td>
											</tr>
											{isOpen &&
												(attrErrors[e.id] ? (
													<tr className="sw-attr-row">
														<td colSpan={6}>
															<ActionError>Could not load event attributions.</ActionError>{' '}
															<button
																className="sw-btn sw-btn--ghost"
																type="button"
																onClick={() => void loadAttributions(e.id)}
															>
																Retry
															</button>
														</td>
													</tr>
												) : attrs === undefined ? (
													<tr key={`${e.id}-loading`} className="sw-attr-row">
														<td
															className="sw-attr-row__lead"
															colSpan={6}
															style={{ fontSize: 12, color: 'var(--color-muted)' }}
														>
															Loading…
														</td>
													</tr>
												) : attrs.length === 0 ? (
													<tr key={`${e.id}-empty`} className="sw-attr-row">
														<td
															className="sw-attr-row__lead"
															colSpan={6}
															style={{ fontSize: 12, color: 'var(--color-muted)' }}
														>
															No attributions recorded for this wake.
														</td>
													</tr>
												) : (
													attrs.map(a => (
														<AttrRow
															key={a.id}
															a={a}
															smbWake={a.id === attrs.find(isSmbdAttribution)?.id ? e : null}
															timedFlush={attrs.some(x => x.is_primary && x.source === 'txg_candidate')}
														/>
													))
												))}
										</Fragment>
									);
								})}
							</tbody>
						</table>
						{(hasMore || moreError) && (
							<div className="sw-card__body" style={{ textAlign: 'center' }}>
								{moreError && (
									<div role="alert" style={{ color: 'var(--color-muted)', fontSize: 12, marginBottom: 8 }}>
										Could not load more wake events: {moreError}
									</div>
								)}
								<button
									type="button"
									className="sw-btn sw-btn--ghost"
									disabled={loadingMore}
									onClick={() => void loadMore()}
								>
									{loadingMore ? 'Loading…' : 'Load more'}
								</button>
							</div>
						)}
					</div>
				)}
			</section>
		</div>
	);
}
