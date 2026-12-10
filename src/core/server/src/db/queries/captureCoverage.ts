import type { Database } from 'bun:sqlite';
import {
	CAPTURE_COVERAGE_STREAMS,
	type CaptureCoverage,
	type CaptureStatus,
	type EnhancedTracingEffective,
	type PoolCaptureCoverage,
	type StreamCoverage,
} from '@spinwatch/shared';
import { getConfig } from '../index';
import { monitoredPools } from '../../poller/alerts/monitoredPools';
import type { ProbeInfo } from '../../poller/probe-client';
import { readContinuousConfig } from '../../poller/sampler';
import { probeContactIsFreshAt } from '../../presence';
import { captureCoverage, spanSeconds } from './captureSpans';
import { deleteConfig, upsertConfig } from './config';

export const CAPTURE_STATUS_KEY = 'capture_status';
export const COVERAGE_WINDOW_SECONDS = 86_400;

const VERDICTS = ['ok', 'partial', 'failed'] as const;
const WRITER_STATES: EnhancedTracingEffective['state'][] = ['off', 'on', 'unsupported', 'failed', 'partial'];

const known = <T extends string>(values: readonly T[], value: unknown): T | undefined => values.find(v => v === value);

function captureStatus(info: Pick<ProbeInfo, 'capture' | 'enhanced_tracing'>): CaptureStatus | null {
	const capture = info.capture;
	if (!capture) return null;
	const reason = typeof capture.reason === 'string' && capture.reason !== '' ? capture.reason : undefined;
	const verdict = known(VERDICTS, capture.verdict);
	const writerTracing = known(WRITER_STATES, info.enhanced_tracing?.state);
	return {
		backend: capture.backend === 'ebpf' ? 'ebpf' : 'fanotify',
		...(verdict && { verdict }),
		...(reason && { reason }),
		missing_hooks: Array.isArray(capture.missing_hooks)
			? capture.missing_hooks.filter((h): h is string => typeof h === 'string')
			: [],
		...(writerTracing && { writer_tracing: writerTracing }),
	};
}

export function stampCaptureStatus(db: Database, info: Pick<ProbeInfo, 'capture' | 'enhanced_tracing'>): void {
	const status = captureStatus(info);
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

// Covered now: the stream's last span reached within a few drains of now.
function streamCoverage(spans: { from: number; to: number }[], now: number, fresh: number): StreamCoverage {
	const first = spans[0];
	const last = spans[spans.length - 1];
	if (!first || !last) return { covered: false, gap_seconds: 0 };
	const covered = now - last.to <= fresh;
	const end = covered ? last.to : now;
	return { covered, gap_seconds: Math.max(0, end - first.from - spanSeconds(spans)) };
}

export function getCaptureCoverage(db: Database, now: number): CaptureCoverage {
	const config = getConfig(db);
	const continuous = readContinuousConfig(db);
	const fresh = Math.max(3 * continuous.sampleIntervalSeconds, 60);
	const window = { from: now - COVERAGE_WINDOW_SECONDS, to: now };
	const pools: PoolCaptureCoverage[] = [...monitoredPools(db)].sort().map(pool => {
		const spans = captureCoverage(db, pool, window);
		const streams = Object.fromEntries(
			CAPTURE_COVERAGE_STREAMS.map(stream => [stream, streamCoverage(spans[stream], now, fresh)]),
		) as PoolCaptureCoverage['streams'];
		return { pool, streams };
	});
	return {
		status: readCaptureStatus(config, now),
		recording: continuous.enabled,
		window_seconds: COVERAGE_WINDOW_SECONDS,
		pools,
	};
}
