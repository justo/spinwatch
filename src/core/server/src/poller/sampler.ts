// Continuous IO attribution sampler (issue #84).
//
// Runs beside the poll loop on its own cadence. Each tick it drains the probe's
// event buffer through a monotonic seq cursor (no window-boundary gaps or
// double-counts), folds the new activity into in-memory activity sessions
// reusing the wake-agnostic front of the attribution pipeline
// (normalize → enrich → group), and flushes only the sessions that changed in a
// single transaction. A tick with no changed session does zero DB writes.
//
// The whole loop is config-gated on continuous_attribution_enabled (default
// true); when switched off it does nothing but a cheap periodic config check.

import type { Database } from 'bun:sqlite';
import { ProbeHttpError, type ProbeClient, type ProbeEvent } from './probe-client';
import { errString, failureLatch, type Logger } from '../log';
import type { PipelineContext, EnrichedEvent } from './attribution/pipeline';
import { normalize } from './attribution/stages/normalize';
import { enrich } from './attribution/stages/enrich';
import { group } from './attribution/stages/group';
import { SessionTable, type PoolGroup } from './sessions';
import { flushIoSessions, getConfig } from '../db';
import { disabledPools } from '../db/queries/poolMonitoring';

export type ContinuousConfig = {
	enabled: boolean;
	sampleIntervalSeconds: number;
	sessionGapSeconds: number;
	retentionDays: number;
};

const DEFAULTS = {
	sampleIntervalSeconds: 10,
	sessionGapSeconds: 120,
	retentionDays: 7,
} as const;

// How often to re-check config while the feature is disabled. Coarse so an
// off feature costs next to nothing; toggling on takes effect within this.
const DISABLED_POLL_MS = 30_000;

const EPOCH = new Date(0);

export function readContinuousConfig(db: Database): ContinuousConfig {
	const raw = getConfig(db);
	return {
		enabled: raw.continuous_attribution_enabled === 'true',
		sampleIntervalSeconds: Math.min(
			parseIntOr(raw.continuous_sample_interval_seconds, DEFAULTS.sampleIntervalSeconds),
			86_400,
		),
		sessionGapSeconds: parseIntOr(raw.session_gap_seconds, DEFAULTS.sessionGapSeconds),
		retentionDays: parseNonNegIntOr(raw.continuous_retention_days, DEFAULTS.retentionDays),
	};
}

// buildPoolGroups turns a drain batch into per-(identity, dataset) activity groups,
// reusing the attribution pipeline's wake-agnostic core. Events whose path
// doesn't resolve to a pool (outside any ZFS mount) are dropped — they can't be
// attributed to a pool. The pool is the first segment of the dataset: ZFS
// spreads IO across the whole vdev, so the pool is the right physical grain
// (this records activity at the pool level, never per individual drive).
export function buildPoolGroups(events: ProbeEvent[], mountTable: Record<string, string>): PoolGroup[] {
	if (events.length === 0) return [];
	const ctx: PipelineContext = { wakeAt: EPOCH, windowSeconds: 0, pool: null, mountTable };
	const enriched = enrich(normalize(events, ctx), ctx);

	// Bucketed by dataset because `group` keeps one dataset per identity (#423).
	const byDataset = new Map<string, EnrichedEvent[]>();
	for (const e of enriched) {
		if (!e.dataset) continue;
		const list = byDataset.get(e.dataset);
		if (list) list.push(e);
		else byDataset.set(e.dataset, [e]);
	}

	const out: PoolGroup[] = [];
	for (const [dataset, evs] of byDataset) {
		const pool = dataset.split('/')[0]!;
		for (const g of group(evs, ctx)) out.push({ ...g, pool });
	}
	return out;
}

export type SamplerOptions = {
	db: Database;
	probe: ProbeClient;
	signal: AbortSignal;
	watchPaths: () => string[];
	mountTable: () => Record<string, string>;
	log: Logger;
};

export type SamplerHandle = { stop: () => void };

export function startSampler(opts: SamplerOptions): SamplerHandle {
	const { db, probe, signal, log } = opts;

	let timer: ReturnType<typeof setTimeout> | null = null;
	let stopped = false;
	let table: SessionTable | null = null;
	let cursor = 0;
	let dropped = 0;
	let overflows = 0;
	const drainFailure = failureLatch(log, {
		failing: 'continuous drain failed; will retry',
		recovered: 'continuous drain answering again',
	});
	const drainFailed = (e: unknown) => {
		if (signal.aborted) return;
		// Pool discovery is asynchronous at startup. A 503 with this specific
		// reason means wait, while other 503s still need a warning.
		if (e instanceof ProbeHttpError && e.status === 503) {
			try {
				if (JSON.parse(e.body)?.error === 'discovery pending') return;
			} catch {}
		}
		drainFailure.fail(e);
	};

	// finalizeLive closes any live sessions and flushes them, then tears down the
	// table. Used when the feature is toggled off and on graceful stop, so no
	// session is left dangling open in memory.
	const finalizeLive = () => {
		if (!table) return;
		const closed = table.finalizeAll();
		try {
			flushIoSessions(db, closed);
		} catch (e) {
			log.warn('io_sessions final flush failed', { err: errString(e) });
		}
		table = null;
		cursor = 0;
	};

	const schedule = (ms: number) => {
		if (stopped) return;
		timer = setTimeout(() => {
			void tick();
		}, ms);
	};

	const tick = async () => {
		try {
			await step();
		} catch (e) {
			log.error('continuous sampler tick failed', { err: errString(e) });
			schedule(5_000);
		}
	};

	const step = async () => {
		if (stopped) return;
		const cfg = readContinuousConfig(db);

		if (!cfg.enabled) {
			if (table) {
				log.info('continuous attribution disabled; finalizing sessions', {
					open: table.openCount(),
				});
				finalizeLive();
			}
			schedule(DISABLED_POLL_MS);
			return;
		}

		// First enabled tick (cold start or just toggled on): prime the cursor to
		// the current buffer head and discard the backlog, so we attribute activity
		// from "on" forward rather than replaying the whole ring buffer at once.
		if (!table) {
			try {
				const primed = await probe.eventsDrain(0, opts.watchPaths(), signal);
				drainFailure.ok();
				cursor = primed.next_seq;
				dropped = primed.dropped;
				overflows = primed.overflows ?? 0;
			} catch (e) {
				drainFailed(e);
				schedule(cfg.sampleIntervalSeconds * 1_000);
				return;
			}
			table = new SessionTable(cfg.sessionGapSeconds, cfg.sampleIntervalSeconds);
			log.info('continuous attribution enabled', {
				cursor,
				gap_seconds: cfg.sessionGapSeconds,
				interval_seconds: cfg.sampleIntervalSeconds,
			});
			schedule(cfg.sampleIntervalSeconds * 1_000);
			return;
		}

		// Steady state: drain new events, sessionize, flush only what changed.
		let result;
		try {
			result = await probe.eventsDrain(cursor, opts.watchPaths(), signal);
		} catch (e) {
			drainFailed(e);
			schedule(cfg.sampleIntervalSeconds * 1_000);
			return;
		}
		drainFailure.ok();
		cursor = result.next_seq;
		if (result.dropped > dropped) {
			log.warn('probe event buffer overflowed; some continuous activity was lost', {
				dropped: result.dropped,
				since_last: result.dropped - dropped,
			});
			dropped = result.dropped;
		}
		const overflowCount = result.overflows ?? 0;
		// A probe restart zeroes its counter; what it counts since then is all new.
		const overflowBase = overflowCount < overflows ? 0 : overflows;
		if (overflowCount > overflowBase) {
			log.warn('probe capture queue overflowed; file activity was lost before it reached the buffer', {
				overflows: overflowCount,
				since_last: overflowCount - overflowBase,
			});
		}
		overflows = overflowCount;

		const nowUnix = Math.floor(Date.now() / 1_000);
		const disabled = disabledPools(db);
		const groups = buildPoolGroups(result.events, opts.mountTable()).filter(g => !disabled.has(g.pool));
		const dirty = table.ingest(groups, nowUnix);
		if (dirty.length > 0) {
			try {
				flushIoSessions(db, dirty);
			} catch (e) {
				log.warn('io_sessions flush failed', { err: errString(e) });
			}
		}

		schedule(cfg.sampleIntervalSeconds * 1_000);
	};

	void tick();

	return {
		stop: () => {
			if (stopped) return;
			stopped = true;
			if (timer) clearTimeout(timer);
			timer = null;
			finalizeLive();
		},
	};
}

// 0 is a real setting here ("keep forever"), unlike the interval keys.
function parseNonNegIntOr(v: string | undefined, fallback: number): number {
	if (!v) return fallback;
	const n = parseInt(v, 10);
	return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parseIntOr(v: string | undefined, fallback: number): number {
	if (!v) return fallback;
	const n = parseInt(v, 10);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}
