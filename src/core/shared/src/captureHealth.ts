import type { CaptureState } from './captureCoverage';
import type { EnhancedTracingEffective } from './enhancedTracing';

export type CaptureHookState = 'attached' | 'missing' | 'off';

export type CaptureStreamHealth = { rows: number; capacity: number; error?: string };

// One probe drain (about a second), as GET /io/health serves it.
export type CaptureDrainSummary = {
	seq: number;
	at_ms: number;
	duration_us: number;
	hook_calls: Record<string, number>;
	streams: Record<string, CaptureStreamHealth>;
	drops: Record<string, number>;
	// unverified: writer rows outside their pool's sync window, which core drops.
	writers: { state: EnhancedTracingEffective['state']; unverified?: number; settled_ms?: number };
	feed: { next_seq: number; dropped: number; waiting: number };
};

// Core's own side of the feed: its last /io/drain and how far it trails the probe.
export type CaptureFeedConsumer = {
	drained_at_ms: number | null;
	cursor: number | null;
	rows: number | null;
	lag: number | null;
};

// One SSE `health` event from /api/debug/capture. `reset` replaces the history the page holds.
export type CaptureHealthEvent = {
	reset: boolean;
	state: CaptureState | 'unreachable';
	reason: string | null;
	hooks: { hook: string; state: CaptureHookState }[];
	summaries: CaptureDrainSummary[];
	core: CaptureFeedConsumer;
};
