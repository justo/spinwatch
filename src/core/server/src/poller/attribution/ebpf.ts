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
export type WriterEvidence = { from: number; untracked: boolean; final: boolean; zvols: boolean };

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

type LikelyWriter = { attr: WakeAttribution; lastMs: number; kernelThread: boolean };

// Logical writes to the flushing pool while its TXG was open.
function likelyWriters(
	feed: IoCaptureResult,
	pool: string,
	syncMs: number,
	birth: number | null,
	txg: number,
): { named: WakeAttribution[]; rest: WakeAttribution[] } {
	const from = Math.max(birth ?? 0, syncMs - LIKELY_WRITER_LOOKBACK_MS);
	const writers = new Map<string, LikelyWriter>();
	for (const w of feed.rows) {
		if (w.kind !== 'activity' || w.op !== 'write' || w.pool !== pool || !w.proc?.comm || !validCaptureRow(w)) continue;
		if (w.dataset?.split('/')[0] !== pool || w.first_ms > syncMs || w.last_ms < from) continue;
		const firstAt = Math.floor(Math.max(w.first_ms, from) / 1_000);
		const lastMs = Math.min(w.last_ms, syncMs);
		const attr = actorAttribution(w, w.first_ms, 'write', 'low');
		const key = JSON.stringify([identityHash(attr.identity!), attr.dataset]);
		const existing = writers.get(key);
		if (existing) {
			existing.attr.write_count += attr.write_count;
			existing.attr.first_event_at = Math.min(existing.attr.first_event_at, firstAt);
			existing.lastMs = Math.max(existing.lastMs, lastMs);
			continue;
		}
		writers.set(key, {
			attr: {
				...attr,
				source: 'txg_candidate',
				first_event_at: firstAt,
				detail: `Wrote to ${attr.dataset} before TXG ${txg} flushed · membership not verified`,
			},
			lastMs,
			kernelThread: w.proc.kernel_thread === true,
		});
	}
	const named: WakeAttribution[] = [];
	const rest: WakeAttribution[] = [];
	const seen = new Set<string>();
	const ranked = [...writers.entries()].sort(
		([ka, a], [kb, b]) => b.lastMs - a.lastMs || b.attr.write_count - a.attr.write_count || ka.localeCompare(kb),
	);
	for (const [, { attr, lastMs, kernelThread }] of ranked) {
		attr.last_event_at = Math.floor(lastMs / 1_000);
		const identity = identityHash(attr.identity!);
		if (kernelThread || seen.has(identity)) rest.push(attr);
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
	evidence: Partial<WriterEvidence> & { zeroReadWindow?: PowerBracket } = {},
): CaptureAttribution {
	const { from: writerFrom = 0, untracked = false, final = false, zvols = false, zeroReadWindow } = evidence;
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
	if (reads.some(r => r.first_ms <= bracket.from)) return unavailable();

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
	const attrs: WakeAttribution[] = [];
	const actors = new Set<string>();
	const details: WakeAttribution[] = [];
	const flushes: string[] = [];
	for (const row of simultaneous) {
		const ambiguous = mixedVdevs || simultaneous.length > 1;
		if (row.kind === 'disk_read') {
			const worker = row.proc?.kernel_thread || /^z_rd_int(?:$|[_/])/.test(row.proc?.comm ?? '');
			const noWakingReads = zeroReadWindow && zeroReadWindow.from <= row.first_ms && row.first_ms <= zeroReadWindow.to;
			const attr = actorAttribution(
				row,
				row.first_ms,
				'read',
				ambiguous || noWakingReads || worker || !row.proc?.comm ? 'medium' : 'high',
			);
			if (row.last_ms > bracket.to) attr.read_count = 1;
			if (worker) attr.detail = 'Read miss observed in a ZFS worker. The original issuer is unknown.';
			else if (!row.proc?.comm) attr.detail = 'The issuing process is unknown.';
			else if (noWakingReads)
				attr.detail = 'Pool read miss with an awake peer and zero sampled read completions on the waking drives.';
			else if (mixedVdevs) attr.detail = 'This pool has alternate vdevs. The read miss identifies the pool.';
			const key = attr.identity ? identityHash(attr.identity) : attr.process_name;
			if (actors.has(key)) continue;
			actors.add(key);
			attrs.push(attr);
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
				w.proc?.comm &&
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
			zvols ||
			!settled ||
			insufficientHistory ||
			(birth === null && observedWriters.length === 0) ||
			overlaps(inactive, birth ?? 0, row.first_ms) ||
			overlaps(loss, birth ?? bracket.from, bracket.to) ||
			observedWriters.some(w => overlaps(loss, w.first_ms, Math.max(w.last_ms, row.last_ms)));
		const writers = new Map<string, { attr: WakeAttribution; kernelThread: boolean }>();
		for (const writer of observedWriters) {
			const attr = actorAttribution(writer, row.first_ms, 'write', ambiguous || writersIncomplete ? 'medium' : 'high');
			const key = JSON.stringify([identityHash(attr.identity!), attr.dataset]);
			const existing = writers.get(key);
			if (existing) existing.attr.write_count += attr.write_count;
			else {
				writers.set(key, {
					attr: { ...attr, detail: `Verified writer in TXG ${txg.txg}` },
					kernelThread: writer.proc?.kernel_thread === true,
				});
			}
		}
		if (writersIncomplete) {
			const why = zvols ? ' (zvol writes are not visible)' : '';
			const incomplete = { ...flush, detail: `${flush.detail} · writer capture incomplete${why}` };
			// Likely writers only stand in for verified ones that cannot arrive: none observed, none still settling.
			const likely =
				observedWriters.length === 0 && (settled || final) && txg.ndirty > 0
					? likelyWriters(feed, pool, row.first_ms, birth, txg.txg)
					: { named: [], rest: [] };
			// With zvols the flush may carry no file data at all, so a likely writer is never named as the cause.
			if (likely.named.length > 0 && !zvols) {
				attrs.push(...likely.named);
				details.push(...likely.rest, { ...incomplete, relation: 'flush' });
				continue;
			}
			attrs.push(incomplete);
			details.push(...Array.from(writers.values(), ({ attr }) => attr), ...likely.named, ...likely.rest);
			continue;
		}
		const seen = new Set<string>();
		for (const [, { attr, kernelThread }] of [...writers.entries()].sort(([a], [b]) => a.localeCompare(b))) {
			const identity = identityHash(attr.identity!);
			if (kernelThread || seen.has(identity)) details.push(attr);
			else {
				seen.add(identity);
				attrs.push(attr);
			}
		}
		if (seen.size > 0) details.push({ ...flush, relation: 'flush' });
		else attrs.push(flush);
	}
	attrs[0]!.is_primary = true;
	for (const attr of attrs.slice(1)) attr.relation = 'tie';
	return {
		attrs: [...attrs, ...details],
		status: 'confirmed',
		retry: awaitingWriters,
		...(flushes.length > 0 ? { flushes } : {}),
	};
}
