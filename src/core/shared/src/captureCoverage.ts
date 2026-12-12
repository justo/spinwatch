import type { EnhancedTracingEffective } from './enhancedTracing';

export const CAPTURE_COVERAGE_STREAMS = ['activity', 'reads', 'writers'] as const;
export type CaptureCoverageStream = (typeof CAPTURE_COVERAGE_STREAMS)[number];

// `gap_seconds`: uncovered time in the window after the stream was first covered.
export type StreamCoverage = { covered: boolean; gap_seconds: number };

// starting: waiting for pool discovery or the attach. unavailable lasts until the probe restarts.
export const CAPTURE_STATES = ['starting', 'active', 'unavailable'] as const;
export type CaptureState = (typeof CAPTURE_STATES)[number];

export const CAPTURE_VERDICTS = ['ok', 'partial', 'failed'] as const;
export const WRITER_TRACING_STATES = [
	'off',
	'on',
	'unsupported',
	'failed',
] as const satisfies readonly EnhancedTracingEffective['state'][];

export type CaptureStatus = {
	state: CaptureState;
	// Unix seconds the state last changed, on the probe's clock.
	state_since?: number;
	// Unix seconds core read this status from /info.
	sampled_at?: number;
	verdict?: (typeof CAPTURE_VERDICTS)[number];
	reason?: string;
	missing_hooks: string[];
	writer_tracing?: EnhancedTracingEffective['state'];
	// Unix seconds writer tracing turned on; set only while it is on.
	writer_since?: number;
};

// `has_zvols`: SpinWatch cannot see zvol I/O (#677); set only when the probe found one.
export type PoolCaptureCoverage = {
	pool: string;
	has_zvols?: true;
	streams: Record<CaptureCoverageStream, StreamCoverage>;
};

export type CaptureCoverage = {
	// null while the probe is not reporting.
	status: CaptureStatus | null;
	// Coverage is recorded only while continuous attribution runs.
	recording: boolean;
	window_seconds: number;
	pools: PoolCaptureCoverage[];
};
