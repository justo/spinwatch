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
import { monitoredPools } from '../../poller/alerts/monitoredPools';
import type { ProbeInfo } from '../../poller/probe-client';
import { readContinuousConfig } from '../../poller/sampler';
import { probeContactIsFreshAt } from '../../presence';
import { captureCoverage } from './captureSpans';
import { deleteConfig, upsertConfig } from './config';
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
	if (status) upsertConfig(db, { [CAPTURE_STATUS_KEY]: JSON.stringify(status) });
	else deleteConfig(db, CAPTURE_STATUS_KEY);
}

export function readCaptureStatus(config: Record<string, string | undefined>, now: number): CaptureStatus | null {
	const raw = config[CAPTURE_STATUS_KEY];
	if (!raw || !probeContactIsFreshAt(config, now)) return null;
	try {
		return JSON.parse(raw) as CaptureStatus;
	} catch {
		return null;
	}
}

// Covered now: the stream's last span reached within a few drains of now. Uncovered time grows to now
// only while the stream is expected; once capture stops or with writer tracing off it stops at the last span.
function streamCoverage(
	spans: { from: number; to: number }[],
	now: number,
	fresh: number,
	expected: boolean,
	since = Number.NEGATIVE_INFINITY,
): StreamCoverage {
	const first = spans[0];
	const last = spans[spans.length - 1];
	if (!first || !last) return { covered: false, gap_seconds: 0 };
	const covered = now - last.to <= fresh;
	const start = Math.max(first.from, since);
	const end = covered || !expected ? last.to : now;
	const spanned = spans.reduce((n, s) => n + Math.max(0, Math.min(s.to, end) - Math.max(s.from, start)), 0);
	return { covered, gap_seconds: Math.max(0, end - start - spanned) };
}

function expectedStream(stream: CaptureCoverageStream, status: CaptureStatus | null): boolean {
	if (status?.state !== 'active') return false;
	return stream !== 'writers' || status.writer_tracing === 'on';
}

export function getCaptureCoverage(db: Database, now: number): CaptureCoverage {
	const config = getConfig(db);
	const continuous = readContinuousConfig(db);
	const fresh = Math.max(3 * continuous.sampleIntervalSeconds, 60);
	const status = readCaptureStatus(config, now);
	const window = { from: now - COVERAGE_WINDOW_SECONDS, to: now };
	const zvols = poolsWithZvols(db);
	const pools: PoolCaptureCoverage[] = [...monitoredPools(db)].sort().map(pool => {
		const spans = captureCoverage(db, pool, window);
		const streams = Object.fromEntries(
			CAPTURE_COVERAGE_STREAMS.map(stream => [
				stream,
				streamCoverage(
					spans[stream],
					now,
					fresh,
					expectedStream(stream, status),
					stream === 'writers' ? status?.writer_since : undefined,
				),
			]),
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
