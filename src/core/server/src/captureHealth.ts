import type { CaptureDrainSummary, CaptureFeedConsumer, CaptureHealthEvent } from '@spinwatch/shared';
import type { ProbeClient } from './poller/probe-client';
import { errString, log } from './log';

const POLL_MS = 1_000;
// The probe's ring: about ten minutes of one-second drains.
const KEEP = 600;

type Subscriber = (event: string, data: unknown) => void;

// The sampler's last eBPF /io/drain, for the Debug page's probe → core backlog.
export class CaptureFeedStats {
	private last: { at: number; cursor: number; rows: number } | null = null;

	record(cursor: number, rows: number, at = Date.now()) {
		this.last = { at, cursor, rows };
	}

	// The sampler's cursor means nothing once it finalizes: lag would compare two different feeds.
	reset() {
		this.last = null;
	}

	consumer(probeNextSeq: number | null): CaptureFeedConsumer {
		if (!this.last) return { drained_at_ms: null, cursor: null, rows: null, lag: null };
		const lag = probeNextSeq ? Math.max(0, probeNextSeq - this.last.cursor) : null;
		return { drained_at_ms: this.last.at, cursor: this.last.cursor, rows: this.last.rows, lag };
	}
}

// Polls the probe's /io/health once a second while anyone is subscribed, and never otherwise.
export class CaptureHealthHub {
	private subs = new Set<Subscriber>();
	private summaries: CaptureDrainSummary[] = [];
	private cursor = 0;
	private latest: Pick<CaptureHealthEvent, 'state' | 'reason' | 'hooks'> | null = null;
	private generation = 0;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private ac: AbortController | null = null;

	constructor(
		private readonly probe: ProbeClient | null | undefined,
		private readonly feed = new CaptureFeedStats(),
		private readonly pollMs = POLL_MS,
	) {}

	subscribe(fn: Subscriber): () => void {
		this.subs.add(fn);
		if (this.subs.size === 1) this.start();
		else if (this.latest) fn('health', { ...this.latest, reset: true, summaries: this.summaries, core: this.core() });
		return () => {
			if (this.subs.delete(fn) && this.subs.size === 0) this.stop();
		};
	}

	get subscribers() {
		return this.subs.size;
	}

	private start() {
		this.ac = new AbortController();
		void this.poll(++this.generation, this.ac.signal);
	}

	private stop() {
		this.generation++;
		if (this.timer) clearTimeout(this.timer);
		this.ac?.abort();
		this.timer = this.ac = this.latest = null;
		this.summaries = [];
		this.cursor = 0;
	}

	private core() {
		const newest = this.summaries.at(-1);
		return this.feed.consumer(newest ? newest.feed.next_seq : null);
	}

	private async poll(generation: number, signal: AbortSignal) {
		let event: CaptureHealthEvent;
		try {
			if (!this.probe) throw new Error('no probe configured');
			const health = await this.probe.ioHealth(this.cursor, signal);
			if (generation !== this.generation) return;
			const reset = health.reset === true || this.latest === null;
			this.summaries = (reset ? health.summaries : [...this.summaries, ...health.summaries]).slice(-KEEP);
			this.cursor = health.next_seq;
			this.latest = { state: health.backend, reason: health.reason ?? null, hooks: health.hooks };
			event = { ...this.latest, reset, summaries: reset ? this.summaries : health.summaries, core: this.core() };
		} catch (e) {
			if (generation !== this.generation) return;
			const reset = this.latest === null;
			this.latest = { state: 'unreachable', reason: errString(e), hooks: [] };
			event = { ...this.latest, reset, summaries: reset ? this.summaries : [], core: this.core() };
		}
		for (const sub of this.subs) {
			try {
				sub('health', event);
			} catch (e) {
				log.warn('capture health subscriber failed', { err: errString(e) });
			}
		}
		if (generation === this.generation) {
			this.timer = setTimeout(() => void this.poll(generation, signal), this.pollMs);
		}
	}
}
