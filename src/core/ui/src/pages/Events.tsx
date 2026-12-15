import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';
import type { WakeEvent, WakeAttribution, WakeTie, AttributionSource, ScheduledMatchDTO } from '../api';
import { containerIdentityLabel, isActorSource } from '@spinwatch/shared';
import { useTimeFormat, fmtDatetime } from '../hooks/useTimeFormat';
import { Link } from 'react-router';
import { useStore } from '../store';
import { causePath, processPath } from '../components/identity/route';
import { ClockIcon } from '../components/ui/ClockIcon';
import { SmbClients, isSmbdAttribution } from '../components/SmbClients';
import { ActionError, RequestError } from '../components/ui/RequestError';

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

const CONF_COLOR: Record<string, string> = {
	high: 'var(--tier-awake)',
	medium: 'var(--tier-low-power)',
	low: 'var(--fg-3)',
	unknown: 'var(--fg-3)',
};

const LIKELY_WRITER_TITLE =
	'Wrote to this pool before the ZFS transaction-group flush that reached the disk. Not verified in that flush: ' +
	'a write can fail or land in another flush. Enhanced tracing in Settings verifies writers.';

// Every wake source gets a badge naming the evidence behind the cause.
const SOURCE_BADGE: Record<AttributionSource, { label: string; title: string }> = {
	disk_read: {
		label: 'READ MISS',
		title: 'Observed a ZFS read miss on this pool',
	},
	txg_writer: {
		label: 'TXG WRITER',
		title: 'Verified writing data in the ZFS transaction-group flush that reached the disk',
	},
	txg_candidate: {
		label: 'LIKELY WRITER',
		title: LIKELY_WRITER_TITLE,
	},
	zfs: {
		label: 'ZFS',
		title: 'Detected from ZFS pool maintenance (scrub/resilver/trim), not a file access',
	},
	txg: {
		label: 'TXG',
		title: 'Detected from a ZFS transaction-group flush (file writes or a ZFS operation), not a file access',
	},
	journal: {
		label: 'JOURNAL',
		title: 'Detected from host-daemon activity in the system journal, not a file access',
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
			title="Started when this TrueNAS task was scheduled to run"
			style={{ color: 'var(--tier-scheduled)', fontSize: 11, display: 'flex', alignItems: 'center', gap: 4 }}
		>
			<ClockIcon size={10} />
			<span>{m.name}</span>
			<span style={{ color: 'var(--color-muted)' }}>· {m.schedule}</span>
		</div>
	);
}

const NOTE_STYLE = { color: 'var(--color-muted)', fontSize: 11 } as const;

// The causes a wake could not choose between, named beside the primary rather
// than hidden behind whichever one the list order happened to pick.
function TiedLine({ ties }: { ties: WakeTie[] | undefined }) {
	if (!ties || ties.length === 0) return null;
	return (
		<div
			data-testid="tied-line"
			title="Just as close to the wake: the evidence cannot tell these apart"
			style={NOTE_STYLE}
		>
			{ties.map((t, i) => (
				<Fragment key={`${t.source}:${t.process_name}`}>
					{i === 0 ? 'or ' : ', '}
					<ProcessLink identityId={t.identity_id} source={t.source} name={t.process_name}>
						{t.process_name}
					</ProcessLink>
					<SourceBadge source={t.source} />
				</Fragment>
			))}
		</div>
	);
}

const LIKELY_FLUSH_NOTE = {
	text: 'The flush the writes above likely joined, not a cause of its own',
	title: 'Writers above were seen writing to this pool before the flush, not verified in it',
};

const RELATION_NOTE: Record<'tie' | 'flush', { text: string; title: string }> = {
	tie: {
		text: 'As likely as the primary',
		title: 'Just as close to the wake: the evidence cannot tell it apart from the primary',
	},
	flush: {
		text: 'Committed the change above, not a cause of its own',
		title: 'A ZFS transaction-group flush is how a write or a ZFS operation reaches the disk',
	},
};

function RelationNote({ relation, likely }: { relation: WakeAttribution['relation']; likely: boolean }) {
	if (!relation) return null;
	const note = likely && relation === 'flush' ? LIKELY_FLUSH_NOTE : RELATION_NOTE[relation];
	return (
		<div data-testid={`relation-${relation}`} title={note.title} style={NOTE_STYLE}>
			{note.text}
		</div>
	);
}

function AttrRow({ a, smbWake, likely }: { a: WakeAttribution; smbWake: WakeEvent | null; likely: boolean }) {
	const conf = a.confidence ?? 'unknown';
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
				<RelationNote relation={a.relation} likely={likely} />
				<ScheduledLine m={a.scheduled} />
				{a.dataset && <div style={{ color: 'var(--color-muted)', fontSize: 11 }}>{a.dataset}</div>}
				{a.detail && (
					<div className="sw-mono" style={{ color: 'var(--color-muted)', fontSize: 11, marginTop: 2 }}>
						{a.detail}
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
			<td style={{ fontSize: 12 }} data-label="Confidence">
				<span style={{ color: CONF_COLOR[conf] }}>{conf}</span>
			</td>
		</tr>
	);
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// Each source counts something different; the cell names it rather than sharing one header unit.
function CauseCount({ source, read, write }: { source: string; read: number; write: number }) {
	if (source === 'txg_writer')
		return (
			<span title="Times the writer reached the TXG commit, not file operations">
				{plural(write, 'commit', 'commits')}
			</span>
		);
	if (source === 'disk_read')
		return <span title="Reads that missed ARC and went to the pool">{plural(read, 'read miss', 'read misses')}</span>;
	if (source === 'txg_candidate')
		return (
			<span title="File-system write calls before the flush, not proof they were in it">
				{plural(write, 'write call', 'write calls')}
			</span>
		);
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
	const { hour12 } = useTimeFormat();
	const latestWake = useStore(s => s.latestWakeEvent);
	const drives = useStore(s => s.drives);
	const [events, setEvents] = useState<WakeEvent[]>([]);
	const [loading, setLoading] = useState(true);
	const [loaded, setLoaded] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [pool, setPool] = useState<string | null>(null);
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
	const [knownPools, setKnownPools] = useState<string[]>([]);
	const [expanded, setExpanded] = useState<Set<number>>(new Set());
	const [attrErrors, setAttrErrors] = useState<Record<number, boolean>>({});
	const [attrCache, setAttrCache] = useState<Record<number, WakeAttribution[]>>({});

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
					const { events: e, nextCursor: next } = await api.getEventsPage({
						limit: PAGE_SIZE,
						...(asked ? { pool: asked } : {}),
					});
					if (gen !== generation.current) {
						again.current = true;
						continue;
					}
					setEvents(prev => [...prev.filter(w => !e.some(x => x.id === w.id)), ...e].sort(newestFirst));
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
	}, []);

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
	}, [poolChoices]);

	const loadAttributions = useCallback(async (id: number) => {
		setAttrErrors(prev => ({ ...prev, [id]: false }));
		try {
			const rows = await api.getEventAttributions(id);
			setAttrCache(prev => ({ ...prev, [id]: rows }));
		} catch {
			setAttrErrors(prev => ({ ...prev, [id]: true }));
		}
	}, []);

	// The SSE payload lacks the process link and scheduled line, so the row is
	// shown at once and then replaced by the full one (#528).
	// A wake that arrived before this page mounted is in the initial fetch already.
	const wakeAtMount = useRef(latestWake);
	useEffect(() => {
		if (latestWake === null || latestWake === wakeAtMount.current) return;
		if (poolRef.current && latestWake.pool !== poolRef.current) return;
		if (latestWake.attribution_updated) void loadAttributions(latestWake.id);
		setEvents(prev => (prev.some(w => w.id === latestWake.id) ? prev : [latestWake, ...prev]));
		load();
	}, [latestWake, load, loadAttributions]);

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
						<p>{pool ? `No wake events recorded for ${pool}.` : 'No wake events recorded yet.'}</p>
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
									<th>Count</th>
									<th>Confidence</th>
								</tr>
							</thead>
							<tbody>
								{events.map(e => {
									const isOpen = expanded.has(e.id);
									const attrs = attrCache[e.id];
									const conf = e.attribution_confidence ?? 'unknown';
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
													) : (
														<span style={{ color: 'var(--color-muted)' }}>
															{e.attribution_status === 'unavailable'
																? 'Attribution unavailable'
																: e.attribution_status === 'unresolved'
																	? 'Cause unresolved'
																	: '—'}
														</span>
													)}
													{e.attribution_source && <SourceBadge source={e.attribution_source} />}
													<TiedLine ties={e.waker_ties} />
													<ScheduledLine m={e.scheduled} />
													{e.possible_cause && (
														<div
															data-testid="possible-cause"
															style={{
																whiteSpace: 'normal',
																overflowWrap: 'anywhere',
																maxWidth: 370,
																color: 'var(--color-muted)',
																fontSize: 11,
															}}
														>
															Possible cause ·{' '}
															<ProcessLink
																identityId={null}
																source={e.possible_cause.schedule_only ? null : e.possible_cause.source}
																name={e.possible_cause.name}
															>
																{e.possible_cause.name}
															</ProcessLink>{' '}
															· {e.possible_cause.confidence} confidence
															<div>{e.possible_cause.detail}</div>
														</div>
													)}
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
												<td data-label="Count">—</td>
												<td data-label="Confidence">
													<span style={{ color: CONF_COLOR[conf] }}>{e.attribution_confidence ?? '—'}</span>{' '}
													<span style={{ color: 'var(--color-muted)', fontSize: 11 }}>{isOpen ? '▲' : '▼'}</span>
												</td>
											</tr>
											{isOpen &&
												(attrErrors[e.id] ? (
													<tr className="sw-attr-row">
														<td colSpan={7}>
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
															colSpan={7}
															style={{ fontSize: 12, color: 'var(--color-muted)' }}
														>
															Loading…
														</td>
													</tr>
												) : attrs.length === 0 ? (
													<tr key={`${e.id}-empty`} className="sw-attr-row">
														<td
															className="sw-attr-row__lead"
															colSpan={7}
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
															likely={attrs.some(x => x.is_primary && x.source === 'txg_candidate')}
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
