import type { EnhancedTracingEffective } from './enhancedTracing';

export const CAPTURE_COVERAGE_STREAMS = ['activity', 'reads', 'writers'] as const;
export type CaptureCoverageStream = (typeof CAPTURE_COVERAGE_STREAMS)[number];

// `gap_seconds`: uncovered time in the window after the stream was first covered.
export type StreamCoverage = { covered: boolean; gap_seconds: number };

export type CaptureStatus = {
	backend: 'ebpf' | 'fanotify';
	verdict?: 'ok' | 'partial' | 'failed';
	reason?: string;
	missing_hooks: string[];
	writer_tracing?: EnhancedTracingEffective['state'];
};

export type PoolCaptureCoverage = { pool: string; streams: Record<CaptureCoverageStream, StreamCoverage> };

export type CaptureCoverage = {
	// null while the probe is not reporting.
	status: CaptureStatus | null;
	// Coverage is recorded only while continuous attribution runs.
	recording: boolean;
	window_seconds: number;
	pools: PoolCaptureCoverage[];
};
