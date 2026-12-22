// Continuous IO attribution sampler (issue #84).
//
// Runs beside the poll loop on its own cadence. While eBPF capture is active,
// each tick drains the probe's `/io/drain` through a monotonic seq cursor (no
// window-boundary gaps or double-counts), folds the new activity into in-memory
// activity sessions, flushes only the sessions that changed in a single
// transaction, and records each monitored pool's coverage by stream.
//
// The whole loop is config-gated on continuous_attribution_enabled; when
// switched off, or while capture is not active, it does nothing but a cheap
// periodic check.

import type { Database } from 'bun:sqlite';
import type { CaptureFeedStats } from '../captureHealth';
import { flushIoSessions, getConfig, type IoSession } from '../db';
import { type CaptureRetentionLoss, recordCaptureDrain } from '../db/queries/captureSpans';
import { disabledPools } from '../db/queries/poolMonitoring';
import { errString, failureLatch, type Logger } from '../log';
import { reportedPools } from './alerts/monitoredPools';
import { buildCaptureGroups, CaptureSessions } from './capture-sessions';
import { type IoCaptureGap, type IoCaptureResult, type ProbeClient, ProbeHttpError } from './probe-client';
import { SessionTable } from './sessions';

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

type PendingCoverage = { pools: Set<string>; from: number; to: number; gaps: IoCaptureGap[]; generation?: string };

export function continuousEnabledAt(db: Database): number | undefined {
	return db
		.query<{ updated_at: number }, []>(
			"SELECT updated_at FROM config WHERE key = 'continuous_attribution_enabled' AND value = 'true'",
		)
		.get()?.updated_at;
}

// Rechecked between prune batches. Avoid loading the full config, including probe snapshots.
export function readSessionRetentionDays(db: Database): number {
	const row = db.query<{ value: string }, []>("SELECT value FROM config WHERE key = 'continuous_retention_days'").get();
	return sessionRetentionDays(row?.value);
}

export function readContinuousConfig(db: Database): ContinuousConfig {
	const raw = getConfig(db);
	return {
		enabled: raw.continuous_attribution_enabled === 'true',
		sampleIntervalSeconds: Math.min(
			parseIntOr(raw.continuous_sample_interval_seconds, DEFAULTS.sampleIntervalSeconds),
			86_400,
		),
		sessionGapSeconds: parseIntOr(raw.session_gap_seconds, DEFAULTS.sessionGapSeconds),
		retentionDays: sessionRetentionDays(raw.continuous_retention_days),
	};
}

export type SamplerOptions = {
	db: Database;
	probe: ProbeClient;
	signal: AbortSignal;
	capturing: () => boolean;
	captureFeed?: CaptureFeedStats;
	log: Logger;
};

export type SamplerHandle = { stop: () => void; reset: () => void };

export function startSampler(opts: SamplerOptions): SamplerHandle {
	const { db, probe, signal, log } = opts;

	let timer: ReturnType<typeof setTimeout> | null = null;
	let stopped = false;
	let table: SessionTable | null = null;
	let cursor = 0;
	let dropped = 0;
	let lastThroughMs = 0;
	let generation: string | undefined;
	let recordingSince: number | undefined;
	let lastWatchedPools: Set<string> | undefined;
	let captureSessions = new CaptureSessions();
	let epoch = 0;
	const pending = new Set<IoSession>();
	const pendingRetentionLosses: CaptureRetentionLoss[] = [];
	let pendingCoverage: PendingCoverage | undefined;
	const kstatFailure = failureLatch(log, {
		failing: 'continuous TXG lookup failed; will retry',
		recovered: 'continuous TXG lookup answering again',
	});
	const drain = async (since: number): Promise<IoCaptureResult> => {
		const result: IoCaptureResult = await probe.ioDrain(since, signal);
		if (!Array.isArray(result.rows) || !Array.isArray(result.gaps) || !Number.isSafeInteger(result.next_seq)) {
			throw new Error('Missing eBPF drain data');
		}
		return result;
	};
	const hasPending = () => pending.size > 0 || pendingRetentionLosses.length > 0 || pendingCoverage !== undefined;
	const flushPending = (final = false) => {
		try {
			flushIoSessions(db, [...pending], () => {
				if (!pendingCoverage && pendingRetentionLosses.length === 0) return;
				const { pools = [], from = 0, to = 0, gaps = [], generation } = pendingCoverage ?? {};
				recordCaptureDrain(db, pools, from, to, gaps, { retentionLosses: pendingRetentionLosses, generation });
			});
			pending.clear();
			pendingRetentionLosses.length = 0;
			pendingCoverage = undefined;
		} catch (e) {
			log.warn(final ? 'io_sessions final flush failed' : 'io_sessions flush failed', { err: errString(e) });
		}
	};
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
		for (const row of table?.finalizeAll() ?? []) pending.add(row);
		if (hasPending()) flushPending(true);
		table = null;
		cursor = 0;
		lastThroughMs = 0;
		generation = undefined;
		recordingSince = undefined;
		lastWatchedPools = undefined;
		captureSessions = new CaptureSessions();
		opts.captureFeed?.reset();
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
		const started = epoch;
		const cfg = readContinuousConfig(db);

		if (!cfg.enabled) {
			if (table) log.info('continuous attribution disabled; finalizing sessions', { open: table.openCount() });
			if (table || hasPending()) finalizeLive();
			schedule(DISABLED_POLL_MS);
			return;
		}
		if (!opts.capturing()) {
			if (table || hasPending()) finalizeLive();
			schedule(cfg.sampleIntervalSeconds * 1_000);
			return;
		}
		const enabledAt = continuousEnabledAt(db);
		if (table && recordingSince !== enabledAt) finalizeLive();
		const runChanged = () => epoch !== started || continuousEnabledAt(db) !== enabledAt;
		// A rolled-back write is retried whole before the cursor moves, so at most one drain's coverage waits.
		if (hasPending()) flushPending();
		if (hasPending()) return schedule(cfg.sampleIntervalSeconds * 1_000);

		// First enabled tick (cold start or just toggled on): prime the cursor to
		// the current buffer head and discard the backlog, so we attribute activity
		// from "on" forward rather than replaying the whole ring buffer at once.
		if (!table) {
			try {
				const primed = await drain(0);
				if (stopped) return;
				if (runChanged()) return schedule(0);
				drainFailure.ok();
				cursor = primed.next_seq;
				opts.captureFeed?.record(cursor, 0);
				dropped = primed.dropped;
				lastThroughMs = primed.through_ms;
				generation = primed.generation;
				lastWatchedPools = reportedPools(db, Math.floor(Date.now() / 1_000));
			} catch (e) {
				drainFailed(e);
				schedule(cfg.sampleIntervalSeconds * 1_000);
				return;
			}
			table = new SessionTable(cfg.sessionGapSeconds);
			recordingSince = enabledAt;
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
			result = await drain(cursor);
		} catch (e) {
			drainFailed(e);
			schedule(cfg.sampleIntervalSeconds * 1_000);
			return;
		}
		if (stopped) return;
		if (runChanged()) return schedule(0);
		if (!opts.capturing()) {
			schedule(cfg.sampleIntervalSeconds * 1_000);
			return;
		}
		drainFailure.ok();
		const sameGeneration = !!generation && result.generation === generation;
		const changedGeneration = !!generation && !!result.generation && !sameGeneration;
		const retentionReset =
			result.cursor_reset && sameGeneration && result.next_seq > cursor && result.through_ms >= lastThroughMs;
		const previousWatchedPools = lastWatchedPools;
		const beforeResetThroughMs = lastThroughMs;
		if (result.cursor_reset || changedGeneration || result.next_seq < cursor || result.through_ms < lastThroughMs) {
			finalizeLive();
			dropped = result.dropped;
			table = new SessionTable(cfg.sessionGapSeconds);
			recordingSince = enabledAt;
		}
		const previousThroughMs = retentionReset ? beforeResetThroughMs : lastThroughMs;
		cursor = result.next_seq;
		opts.captureFeed?.record(cursor, result.rows.length);
		lastThroughMs = result.through_ms;
		generation = result.generation;
		if (result.dropped > dropped) {
			log.warn('probe event buffer overflowed; some continuous activity was lost', {
				dropped: result.dropped,
				since_last: result.dropped - dropped,
			});
			dropped = result.dropped;
		}

		const nowUnix = Math.floor(Date.now() / 1_000);
		const disabled = disabledPools(db);
		const capture = result;
		const groups = buildCaptureGroups(
			capture.rows.filter(r => r.kind === 'activity'),
			capture.gaps,
		);
		const physical = await captureSessions.ingest(capture, probe, signal, e => {
			if (signal.aborted) return;
			if (e === undefined) kstatFailure.ok();
			else kstatFailure.fail(e);
		});
		if (stopped) return;
		if (runChanged() || !opts.capturing()) return schedule(0);
		for (const row of physical) if (!disabled.has(row.pool)) pending.add(row);
		const dirty = table.ingest(
			groups.filter(g => !disabled.has(g.pool)),
			nowUnix,
			Math.floor(capture.through_ms / 1_000),
		);
		for (const row of dirty) pending.add(row);
		const pools = reportedPools(db, nowUnix);
		lastWatchedPools = pools;
		if (retentionReset && previousThroughMs > 0 && capture.from_ms > previousThroughMs + 1) {
			pendingRetentionLosses.push({
				pools: [...pools].filter(pool => previousWatchedPools?.has(pool)),
				from: Math.floor((previousThroughMs + 1) / 1_000),
				to: Math.ceil(capture.from_ms / 1_000),
			});
		}
		if (capture.through_ms > 0) {
			const to = Math.floor(capture.through_ms / 1_000);
			const from =
				previousThroughMs > 0
					? Math.max(Math.floor(previousThroughMs / 1_000), Math.ceil(capture.from_ms / 1_000))
					: to;
			pendingCoverage = { pools, from, to, gaps: capture.gaps, generation: capture.generation };
		}
		if (hasPending()) flushPending();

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
		// Live rows hold ids from the replaced database, so they are dropped, never flushed.
		reset: () => {
			epoch++;
			pending.clear();
			pendingRetentionLosses.length = 0;
			pendingCoverage = undefined;
			table = null;
			cursor = 0;
			lastThroughMs = 0;
			generation = undefined;
			recordingSince = undefined;
			lastWatchedPools = undefined;
			captureSessions = new CaptureSessions();
		},
	};
}

// 0 is a real setting here ("keep forever"), unlike the interval keys.
function sessionRetentionDays(v: string | undefined): number {
	const fallback = DEFAULTS.retentionDays;
	if (!v) return fallback;
	const n = parseInt(v, 10);
	return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parseIntOr(v: string | undefined, fallback: number): number {
	if (!v) return fallback;
	const n = parseInt(v, 10);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}
