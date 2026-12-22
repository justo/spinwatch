import type { Database } from 'bun:sqlite';
import {
	CAPTURE_COVERAGE_STREAMS,
	CAPTURE_STATES,
	CAPTURE_VERDICTS,
	type CaptureCoverage,
	type CaptureCoverageStream,
	type CaptureStatus,
	type PoolCaptureCoverage,
	type StreamCoverage,
	WRITER_TRACING_STATES,
} from '@spinwatch/shared';
import { getConfig } from '../index';
import { reportedPools } from '../../poller/alerts/monitoredPools';
import type { ProbeInfo } from '../../poller/probe-client';
import { continuousEnabledAt, readContinuousConfig } from '../../poller/sampler';
import { parseIntOr, probeContactIsFreshAt } from '../../presence';
import { clipIntervals, type Interval } from '../../changes/comparison';
import { captureCoverage, captureLoss, spanSeconds } from './captureSpans';
import { deleteConfig, upsertConfig } from './config';
import { poolCaptureStart } from './poolMonitoring';
import { poolsWithZvols } from './pools';

export const CAPTURE_STATUS_KEY = 'capture_status';
export const COVERAGE_WINDOW_SECONDS = 86_400;

const known = <T extends string>(values: readonly T[], value: unknown): T | undefined => values.find(v => v === value);

function captureStatus(info: Pick<ProbeInfo, 'capture' | 'enhanced_tracing'>, sampledAt: number): CaptureStatus | null {
	const capture = info.capture;
	if (!capture) return null;
	const reason = typeof capture.reason === 'string' && capture.reason !== '' ? capture.reason : undefined;
	const verdict = known(CAPTURE_VERDICTS, capture.verdict);
	const writerTracing = known(WRITER_TRACING_STATES, info.enhanced_tracing?.state);
	const sinceMs = info.enhanced_tracing?.since_ms;
	const stateSince = typeof capture.since_ms === 'number' ? Math.floor(capture.since_ms / 1000) : undefined;
	const writerSince = writerTracing === 'on' && typeof sinceMs === 'number' ? Math.floor(sinceMs / 1000) : undefined;
	return {
		state: known(CAPTURE_STATES, capture.state) ?? 'unavailable',
		...(stateSince !== undefined && { state_since: stateSince }),
		...(typeof capture.generation === 'string' && capture.generation && { generation: capture.generation }),
		sampled_at: sampledAt,
		...(verdict && { verdict }),
		...(reason && { reason }),
		missing_hooks: Array.isArray(capture.missing_hooks)
			? capture.missing_hooks.filter((h): h is string => typeof h === 'string')
			: [],
		...(writerTracing && { writer_tracing: writerTracing }),
		...(writerSince !== undefined && { writer_since: writerSince }),
	};
}

export function stampCaptureStatus(
	db: Database,
	info: Pick<ProbeInfo, 'capture' | 'enhanced_tracing'>,
	sampledAt = Math.floor(Date.now() / 1000),
): void {
	const status = captureStatus(info, sampledAt);
	if (!status) {
		deleteConfig(db, CAPTURE_STATUS_KEY);
		return;
	}
	const last = db.query<{ value: string }, [string]>('SELECT value FROM config WHERE key = ?').get(CAPTURE_STATUS_KEY);
	const previous = readStoredCaptureStatus(last?.value);
	const sameFeed = previous?.state_since === status.state_since && previous?.generation === status.generation;
	if (status.state === 'active') {
		const sameActivation = sameFeed && previous?.state === 'active';
		status.active_observed_at = (sameActivation ? previous.active_observed_at : undefined) ?? sampledAt;
	}
	if (status.writer_tracing === 'on') {
		const sameActivation =
			sameFeed && previous?.writer_tracing === 'on' && previous.writer_since === status.writer_since;
		status.writer_observed_at = (sameActivation ? previous.writer_observed_at : undefined) ?? sampledAt;
	}
	upsertConfig(db, { [CAPTURE_STATUS_KEY]: JSON.stringify(status) });
}

export function readCaptureStatus(config: Record<string, string | undefined>, now: number): CaptureStatus | null {
	return probeContactIsFreshAt(config, now) ? readStoredCaptureStatus(config[CAPTURE_STATUS_KEY]) : null;
}

function readStoredCaptureStatus(raw: string | undefined): CaptureStatus | null {
	if (!raw) return null;
	try {
		return JSON.parse(raw) as CaptureStatus;
	} catch {
		return null;
	}
}

function streamCoverage(
	spans: Interval[],
	losses: Interval[],
	window: Interval,
	fresh: number,
	firstDrainGrace: number,
	expected: boolean,
	startedAt: number,
	firstObservedAt: number,
	sampledAt: number,
): StreamCoverage {
	const last = spans.at(-1);
	const end = last && last.to > startedAt ? last.to : undefined;
	const covered = end !== undefined && sampledAt - end <= fresh;
	const firstExpectedAt = Math.max(startedAt, firstObservedAt);
	const starting = expected && !covered && sampledAt - firstExpectedAt <= (end === undefined ? firstDrainGrace : fresh);
	const missingFrom = Math.max(end ?? -Infinity, firstExpectedAt);
	const gaps =
		expected && !covered && !starting && Number.isFinite(missingFrom)
			? [...losses, { from: missingFrom, to: sampledAt }]
			: losses;
	const gapSeconds = spanSeconds(clipIntervals(gaps, window));
	return { covered, gap_seconds: gapSeconds, ...(starting && { starting: true as const }) };
}

function expectedStream(stream: CaptureCoverageStream, status: CaptureStatus | null): boolean {
	if (status?.state !== 'active') return false;
	return stream !== 'writers' || status.writer_tracing === 'on';
}

export function getCaptureCoverage(db: Database, now: number): CaptureCoverage {
	const config = getConfig(db);
	const continuous = readContinuousConfig(db);
	const fresh = Math.max(3 * continuous.sampleIntervalSeconds, 60);
	const pollInterval = parseIntOr(config.poll_interval_seconds, 30);
	const status = readCaptureStatus(config, now);
	const window = { from: now - COVERAGE_WINDOW_SECONDS, to: now };
	const session = db
		.query<{ started_at: number }, [number]>(
			'SELECT started_at FROM daemon_sessions WHERE started_at <= ? ORDER BY started_at DESC LIMIT 1',
		)
		.get(now);
	const enabledAt = continuousEnabledAt(db);
	const activatedAt = Math.max(
		session?.started_at ?? -Infinity,
		enabledAt !== undefined && enabledAt <= now ? enabledAt : -Infinity,
		status?.state_since ?? -Infinity,
	);
	const sampledAt = status?.state === 'active' ? Math.min(status.sampled_at ?? now, now) : now;
	const zvols = poolsWithZvols(db);
	const pools: PoolCaptureCoverage[] = [...reportedPools(db, now)].sort().map(pool => {
		const poolStartedAt = Math.max(activatedAt, poolCaptureStart(db, pool));
		const spans = captureCoverage(db, pool, window, status?.generation);
		const losses = captureLoss(db, pool, window);
		const streams = Object.fromEntries(
			CAPTURE_COVERAGE_STREAMS.map(stream => {
				const writer = stream === 'writers';
				const expected = continuous.enabled && expectedStream(stream, status);
				return [
					stream,
					streamCoverage(
						spans[stream],
						losses[stream],
						window,
						fresh,
						// A newly monitored pool must reach the probe in the next /drives poll.
						poolStartedAt > activatedAt ? pollInterval + fresh : fresh,
						expected,
						Math.max(poolStartedAt, writer ? (status?.writer_since ?? -Infinity) : -Infinity),
						Math.max(
							status?.active_observed_at ?? -Infinity,
							writer ? (status?.writer_observed_at ?? -Infinity) : -Infinity,
						),
						expected ? sampledAt : now,
					),
				];
			}),
		) as PoolCaptureCoverage['streams'];
		return { pool, ...(zvols.has(pool) && { has_zvols: true as const }), streams };
	});
	return {
		status,
		recording: continuous.enabled,
		window_seconds: COVERAGE_WINDOW_SECONDS,
		pools,
	};
}
