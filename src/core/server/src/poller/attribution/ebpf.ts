import { isTransport, continuesRead, READ_EVIDENCE, UNNAMED_READ } from './transport';
import type { WakeAttribution, WakeAttributionStatus } from '../../db';
import { identityHash } from '../../db/identities';
import type {
	CaptureStream,
	IoCaptureGap,
	IoCaptureResult,
	IoCaptureRow,
	ProbeClient,
	TxgOutcomes,
	TxgSample,
} from '../probe-client';
import type { AttributionGroup, PipelineContext } from './pipeline';
import { enrich } from './stages/enrich';
import { group } from './stages/group';
import { normalize } from './stages/normalize';
import { TXG_ATTRIBUTION_LABEL, TXG_METADATA_LABEL, txgDetail } from './causes/txg';

export type PowerBracket = { from: number; to: number };
export type PowerCheck = { standby?: number; awake?: number };
export type CaptureAttribution = {
	attrs: WakeAttribution[];
	status: WakeAttributionStatus;
	retry: boolean;
	flushes?: string[];
};
// `untracked`: writers may be on but the probe reports no settled watermark, so wait one revisit.
// `final`: stop waiting for unsettled writers and report the set as incomplete.
// `zvols`: the pool holds zvols, whose writes no hook sees (#677), so no writer set is complete.
// A missing entry hook can hide a writer even if the feed reports no dropped events.
export type WriterEvidence = {
	from: number;
	untracked: boolean;
	final: boolean;
	zvols: boolean;
	missingWriterHook: boolean;
};
// `peerAwake`: another drive in the pool was awake by the end of the bracket, so it could have served a read.
export type ReadEvidence = { zeroReadWindow: PowerBracket; peerAwake: boolean };

const KSTAT_WINDOW_SECONDS = 300;
const actorContext: PipelineContext = { wakeAt: new Date(0), windowSeconds: 0, pool: null };

export const isWallMs = (ms: unknown): ms is number => typeof ms === 'number' && Number.isSafeInteger(ms) && ms > 0;

export function poolPowerBracket(checks: PowerCheck[]): PowerBracket | null {
	let from = Infinity;
	let to = Infinity;
	for (const { standby, awake } of checks) {
		if (!isWallMs(standby) || !isWallMs(awake) || standby >= awake) return null;
		from = Math.min(from, standby);
		to = Math.min(to, awake);
	}
	return from < to ? { from, to } : null;
}

export function captureActor(row: IoCaptureRow, op: 'read' | 'write'): AttributionGroup | null {
	const proc = row.proc;
	if (!proc?.comm) return null;
	const [event] = normalize(
		[
			{
				process: proc.comm,
				pid: proc.pid,
				container_id: proc.container_id,
				container_name: proc.container,
				op,
				at: new Date(row.first_ms).toISOString(),
				command_line: proc.cmdline,
				// PF_KTHREAD tasks other than kthreadd itself are forked by kthreadd.
				parent_process: proc.kernel_thread ? 'kthreadd' : proc.parent_command,
				user_id: proc.user_id,
				cgroup_path: proc.cgroup_path,
				container_image: proc.container_image,
				compose_project: proc.compose_project,
				compose_service: proc.compose_service,
			},
		],
		actorContext,
	);
	event!.dataset = row.dataset || null;
	const [actor] = enrich([event!], actorContext);
	if (proc.kernel_thread) {
		actor!.identity.process = proc.comm;
		actor!.enrichmentSource = null;
		actor!.knownCause = null;
	}
	return group([actor!], actorContext)[0] ?? null;
}

const CAPTURE_STREAMS = new Set<string>(['activity', 'disk_reads', 'txg_syncs', 'execs', 'txg_writers', 'bytes']);
const WAKE_STREAMS: CaptureStream[] = ['disk_reads', 'txg_syncs'];

export const gapAffects = (gap: IoCaptureGap, stream: CaptureStream, pool?: string) =>
	(pool === undefined || typeof gap.pool !== 'string' || gap.pool === '' || gap.pool === pool) &&
	(typeof gap.stream !== 'string' || !CAPTURE_STREAMS.has(gap.stream) || gap.stream === stream);
const streamGaps = (gaps: IoCaptureGap[], pool: string, ...streams: CaptureStream[]) =>
	gaps.filter(gap => streams.some(stream => gapAffects(gap, stream, pool)));
const overlaps = (gaps: IoCaptureGap[], from: number, to: number) =>
	gaps.some(gap => gap.from_ms <= to && gap.to_ms >= from);

export const txgKey = (pool: string, txg: number) => JSON.stringify([pool, txg]);
export const hasTxg = (r: IoCaptureRow): r is IoCaptureRow & { txg: number } =>
	Number.isSafeInteger(r.txg) && r.txg! > 0;
export const validCaptureRow = (r: IoCaptureRow) =>
	Boolean(r.pool) && isWallMs(r.first_ms) && isWallMs(r.last_ms) && r.first_ms <= r.last_ms;

export function captureCovers(feed: IoCaptureResult, pool: string, bracket: PowerBracket): boolean {
	return (
		isWallMs(feed.from_ms) &&
		isWallMs(feed.through_ms) &&
		feed.from_ms <= bracket.from &&
		feed.through_ms >= bracket.to &&
		Array.isArray(feed.gaps) &&
		!intersectsGap(feed, pool, bracket)
	);
}

// Read and sync gaps decide which came first; activity, exec, byte and writer gaps cannot.
function intersectsGap(feed: IoCaptureResult, pool: string, bracket: PowerBracket): boolean {
	return overlaps(streamGaps(feed.gaps, pool, ...WAKE_STREAMS), bracket.from, bracket.to);
}

export type TxgOutcome = 'pending' | 'idle' | 'written';

const TXG_OUTCOME_LIMIT = 1_024;

// An answer names only a txg, so a txg synced twice in the bracket (a same-name pool) stays unasked.
// Bounded to the lowest txgs, which decide the cause; any past the limit stay pending.
export function outcomeSyncs(syncs: IoCaptureRow[]): IoCaptureRow[] {
	const seen = new Map<number, number>();
	for (const r of syncs) seen.set(r.txg!, (seen.get(r.txg!) ?? 0) + 1);
	return syncs
		.filter(r => seen.get(r.txg!) === 1 && Number.isSafeInteger(r.mono_us) && r.mono_us! > 0)
		.sort((a, b) => a.txg! - b.txg!)
		.slice(0, TXG_OUTCOME_LIMIT);
}

export function txgOutcome(
	pool: string,
	sync: IoCaptureRow,
	outcomes: TxgOutcomes | null,
	asked: IoCaptureRow[],
): TxgOutcome {
	if (!outcomes || outcomes.pool !== pool || !asked.includes(sync)) return 'pending';
	const idle = Array.isArray(outcomes.idle) && outcomes.idle.includes(sync.txg!);
	const written = Array.isArray(outcomes.written) ? outcomes.written.filter(s => s?.txg === sync.txg) : [];
	if (written.length === 0) return idle ? 'idle' : 'pending';
	return !idle && written.every(s => s.pool === pool && s.nwritten > 0) ? 'written' : 'pending';
}

export async function readTxgOutcomes(
	probe: ProbeClient,
	pool: string,
	syncs: IoCaptureRow[],
	signal: AbortSignal,
): Promise<TxgOutcomes | null> {
	const asked = outcomeSyncs(syncs).map(r => ({ txg: r.txg!, mono_us: r.mono_us! }));
	return asked.length > 0 ? probe.zfsTxgOutcomes(pool, asked, signal) : null;
}

export function writeBearingTxgs(samples: TxgSample[]): Map<string, TxgSample> {
	return new Map(
		samples
			.filter(s => Number.isSafeInteger(s.txg) && s.txg > 0 && s.nwritten > 0)
			.map(s => [txgKey(s.pool, s.txg), s]),
	);
}

// The kstat timestamp is when the probe saw the completed TXG. Include time
// after the sync start, then join by ID regardless of the sample timestamp.
export async function readCaptureTxgs(
	probe: ProbeClient,
	syncs: IoCaptureRow[],
	signal: AbortSignal,
): Promise<TxgSample[]> {
	const windows = new Map<string, { pool: string; center: number }>();
	for (const sync of syncs) {
		const center = (Math.floor(sync.first_ms / (KSTAT_WINDOW_SECONDS * 1_000)) + 1) * KSTAT_WINDOW_SECONDS;
		windows.set(JSON.stringify([sync.pool, center]), { pool: sync.pool, center });
	}
	const batches = await Promise.all(
		[...windows.values()].map(({ pool, center }) => probe.zfsTxgs(center, KSTAT_WINDOW_SECONDS, pool, signal)),
	);
	return batches.flat();
}

export function captureSyncs(feed: IoCaptureResult, pool: string, bracket: PowerBracket): IoCaptureRow[] {
	return feed.rows.filter(
		r =>
			r.pool === pool &&
			r.kind === 'txg_sync' &&
			hasTxg(r) &&
			validCaptureRow(r) &&
			r.first_ms >= bracket.from &&
			r.first_ms <= bracket.to,
	);
}

const unavailable = (retry = false): CaptureAttribution => ({ attrs: [], status: 'unavailable', retry });

function actorAttribution(
	row: IoCaptureRow,
	at: number,
	op: 'read' | 'write',
	confidence: WakeAttribution['confidence'],
): WakeAttribution {
	const actor = captureActor(row, op);
	return {
		process_name: actor?.process_name ?? 'ZFS read miss',
		pid: actor?.pid ?? null,
		container_id: actor?.container_id ?? null,
		container_name: actor?.container_name ?? null,
		pool: row.pool,
		source: op === 'read' ? 'disk_read' : 'txg_writer',
		read_count: op === 'read' ? (row.count ?? 1) : 0,
		write_count: op === 'write' ? (row.count ?? 1) : 0,
		first_event_at: Math.floor(at / 1_000),
		last_event_at: Math.floor(at / 1_000),
		confidence,
		raw_process_name: actor?.rawProcess ?? null,
		enrichment_source: actor?.enrichmentSource ?? null,
		dataset: actor?.dataset ?? null,
		identity: actor?.identity,
	};
}

// UNVALIDATED(#649): A TXG open longer than this before its sync start loses its earlier writers, and without a
// TXG birth a writer from the previous TXG can be named. The wake then names the wrong likely writer, or only the flush.
export const LIKELY_WRITER_LOOKBACK_MS = 10_000;

// UNVALIDATED(#649): A cached read can dirty access time. When tracing misses the
// writer, an application seen just before sync and writing during spin-up can
// also be incidental. Never infer membership from the later write.
const ACCESS_BEFORE_SYNC_MS = 1_000;
const WRITE_DURING_WAKE_MS = 10_000;

const isCompletion = (r: IoCaptureRow) => continuesRead(r.proc?.comm ?? '');
const isZfsWorker = (r: IoCaptureRow) => isTransport(r.proc?.comm ?? '', r.proc?.kernel_thread === true);
const isApplication = (r: IoCaptureRow) => Boolean(r.proc?.comm) && !isZfsWorker(r);

// UNVALIDATED(#649): A drive can still answer standby while a read waits for it to spin up. If a drive can serve a
// read and be back in standby this soon, the wake names a reader that did not cause it.
const READ_BEFORE_STANDBY_CHECK_MS = LIKELY_WRITER_LOOKBACK_MS;

// Applications whose read misses were waiting at the standby check, first miss first.
// A ZFS operation that missed before all of them leaves the wake with ZFS.
function waitingReaders(feed: IoCaptureResult, pool: string, bracket: PowerBracket, until: number): IoCaptureRow[] {
	const misses = feed.rows
		.filter(
			r =>
				r.kind === 'disk_read' &&
				r.pool === pool &&
				validCaptureRow(r) &&
				!isCompletion(r) &&
				r.first_ms >= bracket.from - READ_BEFORE_STANDBY_CHECK_MS &&
				r.first_ms <= until &&
				r.last_ms < bracket.from,
		)
		.sort((a, b) => a.first_ms - b.first_ms);
	const apps = misses.filter(isApplication);
	return apps[0]?.first_ms === misses[0]?.first_ms ? apps : [];
}

type Writer = { attr: WakeAttribution; firstMs: number };

// Verified rows arrive at call return, sometimes after the sync. Use the first
// logical write from that same process instance and dataset when we have it.
function writersForSync(
	feed: IoCaptureResult,
	txg: TxgSample,
	syncMs: number,
	birth: number | null,
	verified: IoCaptureRow[],
	confidence: WakeAttribution['confidence'],
	wakeEndMs: number,
) {
	const from = Math.max(birth ?? 0, syncMs - LIKELY_WRITER_LOOKBACK_MS);
	const activity = feed.rows.filter(
		w =>
			w.kind === 'activity' &&
			w.pool === txg.pool &&
			isApplication(w) &&
			w.dataset?.split('/')[0] === txg.pool &&
			validCaptureRow(w) &&
			w.first_ms <= wakeEndMs &&
			w.last_ms >= from,
	);
	const writes = activity.filter(w => w.op === 'write' && w.first_ms <= syncMs);
	const instance = (w: IoCaptureRow) => JSON.stringify([w.proc!.pid, w.proc!.start, w.proc!.comm, w.dataset]);
	const starts = new Map<string, number>();
	if (verified.length) {
		for (const w of writes) {
			const key = instance(w);
			starts.set(key, Math.min(starts.get(key) ?? Infinity, Math.max(w.first_ms, from)));
		}
	}

	const writers = new Map<string, Writer>();
	function add(w: IoCaptureRow, firstMs: number, lastMs: number) {
		const exact = w.kind === 'txg_writer';
		const attr = actorAttribution(w, firstMs, 'write', exact ? confidence : 'low');
		attr.last_event_at = Math.floor(lastMs / 1_000);
		const key = JSON.stringify([identityHash(attr.identity!), attr.dataset]);
		const existing = writers.get(key);
		if (existing) {
			existing.attr.write_count += attr.write_count;
			existing.firstMs = Math.min(existing.firstMs, firstMs);
			existing.attr.first_event_at = Math.min(existing.attr.first_event_at, attr.first_event_at);
			existing.attr.last_event_at = Math.max(existing.attr.last_event_at, attr.last_event_at);
			return;
		}
		attr.source = exact ? 'txg_writer' : 'txg_candidate';
		if (exact) attr.detail = `Verified writer in TXG ${txg.txg}`;
		else if (w.first_ms > syncMs)
			attr.detail = `Read from ${attr.dataset} just before TXG ${txg.txg} flushed and wrote during spin-up`;
		else attr.detail = `Wrote to ${attr.dataset} before TXG ${txg.txg} flushed · membership not verified`;
		writers.set(key, { attr, firstMs });
	}

	for (const w of verified) {
		const start = starts.get(instance(w));
		if (start !== undefined && start < w.first_ms) add(w, start, start);
		else add(w, w.first_ms, w.last_ms);
	}
	if (txg.ndirty > 0 && !verified.length) {
		for (const w of writes) add(w, Math.max(w.first_ms, from), Math.min(w.last_ms, syncMs));
	}

	// Last resort for an access that spans spin-up. Match actual observations
	// on both sides, never a session total or a process first seen after sync.
	if (txg.ndirty > 0 && !writers.size && wakeEndMs > syncMs) {
		const before = Math.max(from, syncMs - ACCESS_BEFORE_SYNC_MS);
		const until = Math.min(wakeEndMs, syncMs + WRITE_DURING_WAKE_MS);
		const readers = new Set<string>();
		for (const w of activity) {
			if (w.op !== 'read' || !w.proc!.start || w.proc!.start === '0' || w.proc!.pid <= 0) continue;
			if ([w.first_ms, w.last_ms].some(ms => before <= ms && ms <= syncMs)) readers.add(instance(w));
		}
		for (const w of activity) {
			if (w.op !== 'write' || w.first_ms <= syncMs || w.first_ms > until) continue;
			if (readers.has(instance(w))) add(w, w.first_ms, Math.min(w.last_ms, until));
		}
	}

	const named: WakeAttribution[] = [];
	const rest: WakeAttribution[] = [];
	const seen = new Set<string>();
	const ranked = [...writers.entries()].sort(([ka, a], [kb, b]) => a.firstMs - b.firstMs || ka.localeCompare(kb));
	for (const [, { attr }] of ranked) {
		const identity = identityHash(attr.identity!);
		if (seen.has(identity)) rest.push(attr);
		else {
			seen.add(identity);
			named.push(attr);
		}
	}
	return { named, rest };
}

// UNVALIDATED(#649): The first pool miss or write-bearing sync inside the power bracket can be incidental
// to the physical HDD wake. An incorrect inference names the wrong pool cause.
export function buildCaptureAttribution(
	feed: IoCaptureResult,
	pool: string,
	bracket: PowerBracket,
	outcomes: TxgOutcomes | null,
	lastAttempt: boolean,
	mixedVdevs: boolean,
	evidence: Partial<WriterEvidence & ReadEvidence> = {},
): CaptureAttribution {
	const { from: writerFrom = 0, untracked = false, final = false, zvols = false, zeroReadWindow, peerAwake } = evidence;
	let awaitingWriters = false;
	if (!captureCovers(feed, pool, bracket)) {
		const noGaps = Array.isArray(feed.gaps) && !intersectsGap(feed, pool, bracket);
		const late = isWallMs(feed.from_ms)
			? feed.from_ms <= bracket.from && feed.through_ms < bracket.to
			: feed.from_ms === 0 && feed.through_ms === 0;
		return unavailable(!lastAttempt && noGaps && late);
	}

	const reads = feed.rows.filter(
		r =>
			r.kind === 'disk_read' &&
			r.pool === pool &&
			validCaptureRow(r) &&
			r.last_ms >= bracket.from &&
			r.first_ms <= bracket.to,
	);
	if (reads.some(r => r.first_ms <= bracket.from && !isCompletion(r))) return unavailable();

	const syncs = captureSyncs(feed, pool, bracket);
	if (syncs.some(r => r.first_ms === bracket.from)) return unavailable();
	const asked = outcomeSyncs(syncs);
	const outcome = (r: IoCaptureRow) => txgOutcome(pool, r, outcomes, asked);
	const candidates = [...reads, ...syncs.filter(r => outcome(r) === 'written')].sort((a, b) => a.first_ms - b.first_ms);
	const first = candidates[0];
	const lateSync = syncs.some(r => r.first_ms <= (first?.first_ms ?? bracket.to) && outcome(r) === 'pending');
	if (lateSync) return unavailable(!lastAttempt);
	if (!first) return { attrs: [], status: 'unresolved', retry: false };

	const simultaneous = candidates.filter(r => r.first_ms === first.first_ms);
	const apps: WakeAttribution[] = [];
	const zfsReads: WakeAttribution[] = [];
	const zfsFlushes: WakeAttribution[] = [];
	const actors = new Set<string>();
	const details: WakeAttribution[] = [];
	const flushes: string[] = [];
	for (const row of simultaneous) {
		const ambiguous = mixedVdevs || simultaneous.length > 1;
		if (row.kind === 'disk_read') {
			if (!isApplication(row)) {
				const at = Math.floor(row.first_ms / 1000);
				zfsReads.push({
					source: 'zfs',
					process_name: UNNAMED_READ,
					pool,
					confidence: 'medium',
					read_count: row.last_ms > bracket.to ? 1 : (row.count ?? 1),
					write_count: 0,
					first_event_at: at,
					last_event_at: at,
					detail: row.proc?.comm ? `ZFS handled the read in ${row.proc.comm}.` : 'The issuing process is unknown.',
				});
				continue;
			}
			const noWakingReads = zeroReadWindow && zeroReadWindow.from <= row.first_ms && row.first_ms <= zeroReadWindow.to;
			const attr = actorAttribution(row, row.first_ms, 'read', ambiguous || noWakingReads ? 'medium' : 'high');
			if (row.last_ms > bracket.to) attr.read_count = 1;
			if (noWakingReads)
				attr.detail = 'Pool read miss with an awake peer and zero sampled read completions on the waking drives.';
			else if (mixedVdevs) attr.detail = 'This pool has alternate vdevs. The read miss identifies the pool.';
			const key = attr.identity ? identityHash(attr.identity) : attr.process_name;
			if (actors.has(key)) continue;
			actors.add(key);
			apps.push(attr);
			continue;
		}

		const txg = outcomes!.written.find(s => s.txg === row.txg)!;
		flushes.push(JSON.stringify([txg.txg, row.first_ms]));
		const at = Math.floor(row.first_ms / 1_000);
		const flush: WakeAttribution = {
			process_name: txg.ndirty > 0 ? TXG_ATTRIBUTION_LABEL : TXG_METADATA_LABEL,
			pool,
			source: 'txg',
			read_count: 0,
			write_count: 0,
			first_event_at: at,
			last_event_at: at,
			confidence: ambiguous ? 'medium' : 'high',
			detail: txgDetail(txg.txg, txg.nwritten, 1),
		};
		const observedWriters = feed.rows.filter(
			w =>
				w.kind === 'txg_writer' &&
				w.pool === pool &&
				w.txg === txg.txg &&
				w.verified === true &&
				isApplication(w) &&
				validCaptureRow(w),
		);
		const writerGaps = streamGaps(feed.gaps, pool, 'txg_writers');
		const inactive = writerGaps.filter(g => g.reason === 'inactive');
		const loss = writerGaps.filter(g => g.reason !== 'inactive');
		const birth = isWallMs(txg.birth_ms) && txg.birth_ms <= row.first_ms ? txg.birth_ms : null;
		const insufficientHistory = birth !== null && birth < Math.max(feed.from_ms, writerFrom);
		const settled = isWallMs(feed.writers_settled_ms)
			? feed.writers_settled_ms >= row.first_ms
			: !untracked || lastAttempt;
		if (!settled && !final) awaitingWriters = true;
		const writersIncomplete =
			evidence.missingWriterHook ||
			zvols ||
			!settled ||
			insufficientHistory ||
			(birth === null && observedWriters.length === 0) ||
			overlaps(inactive, birth ?? 0, row.first_ms) ||
			overlaps(loss, birth ?? bracket.from, bracket.to) ||
			observedWriters.some(w => overlaps(loss, w.first_ms, Math.max(w.last_ms, row.last_ms)));
		if (writersIncomplete) {
			const why = zvols
				? ' (zvol writes are not visible)'
				: evidence.missingWriterHook
					? ' (a write hook is missing)'
					: '';
			flush.detail += ` · writer capture incomplete${why}`;
		}
		// Gaps can hide additional contributors. They do not erase a known writer.
		const { named, rest } = writersForSync(
			feed,
			txg,
			row.first_ms,
			birth,
			observedWriters,
			ambiguous || writersIncomplete ? 'medium' : 'high',
			writersIncomplete ? bracket.to : row.first_ms,
		);
		details.push(...rest);
		if (named.length) {
			apps.push(...named);
			details.push({ ...flush, relation: 'flush' });
		} else zfsFlushes.push(flush);
	}

	// Only a completion worker proves an earlier read. For other ZFS I/O, an awake peer or
	// alternate vdev could have served that read without waking these drives.
	const from = bracket.from - READ_BEFORE_STANDBY_CHECK_MS;
	const historyMissing = feed.from_ms > from || overlaps(streamGaps(feed.gaps, pool, 'disk_reads'), from, bracket.from);
	if (!apps.length && (simultaneous.some(isCompletion) || (peerAwake === false && !mixedVdevs && !historyMissing))) {
		const waiting = waitingReaders(feed, pool, bracket, first.first_ms);
		const uncertain =
			mixedVdevs ||
			peerAwake === true ||
			zeroReadWindow !== undefined ||
			waiting[0]?.first_ms === waiting[1]?.first_ms ||
			historyMissing;
		for (const row of waiting) {
			const attr = actorAttribution(row, row.first_ms, 'read', uncertain ? 'low' : 'medium');
			const key = identityHash(attr.identity!);
			if (actors.has(key)) continue;
			actors.add(key);
			attr.detail = 'Read miss just before the last standby check, followed by disk I/O during spin-up.';
			apps.push(attr);
		}
	}
	if (!apps.length && first.first_ms <= bracket.from) return unavailable();

	const attrs = apps.length ? apps : [zfsFlushes.shift() ?? zfsReads.shift()!];
	for (const read of zfsReads) read.process_name = READ_EVIDENCE;
	details.unshift(...zfsReads, ...zfsFlushes.map(f => ({ ...f, relation: 'flush' as const })));
	attrs[0]!.is_primary = true;
	for (const attr of attrs.slice(1)) attr.relation = 'tie';
	return {
		attrs: [...attrs, ...details],
		status: 'confirmed',
		retry: awaitingWriters,
		...(flushes.length > 0 ? { flushes } : {}),
	};
}
