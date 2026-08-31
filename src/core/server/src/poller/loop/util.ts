import type { ProbeClient } from '../probe-client';
import type { WakeAttribution } from '../../db';

export type Logger = {
	info: (msg: string, fields?: Record<string, unknown>) => void;
	warn: (msg: string, fields?: Record<string, unknown>) => void;
	error: (msg: string, fields?: Record<string, unknown>) => void;
};

export const defaultLogger: Logger = {
	info: (msg, fields) => console.log(JSON.stringify({ level: 'info', msg, ...fields })),
	warn: (msg, fields) => console.log(JSON.stringify({ level: 'warn', msg, ...fields })),
	error: (msg, fields) => console.log(JSON.stringify({ level: 'error', msg, ...fields })),
};

export function errString(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise(resolve => {
		const timer = setTimeout(resolve, ms);
		signal.addEventListener(
			'abort',
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
	});
}

export const unixSeconds = (at: Date): number => Math.floor(at.getTime() / 1000);

// Real pools key by name so every device in the pool is halted together;
// pool-less (allowlist) devices key by their own path so abandoning one does
// not take the others down with it.
export function poolKeyOf(pool: string | null | undefined, device: string): string {
	return pool && pool.length > 0 ? pool : `dev:${device}`;
}

const PROBE_READY_MIN_BACKOFF_MS = 1_000;
const PROBE_READY_MAX_BACKOFF_MS = 30_000;

// Readiness polls /health, the one place it is still the right call after #88:
// readiness genuinely is just "answering", and an unauthenticated bare 200 is
// both the cheapest such signal and the one that cannot fail on credentials
// before the loop has had a chance to report anything. Waiting on /drives would
// spin forever against a probe that is up with a precise explanation to give —
// the loop would never start, so compat state would never be recorded and the
// UI could never show why.
export async function waitForProbe(probe: ProbeClient, signal: AbortSignal, log: Logger): Promise<void> {
	let backoff = PROBE_READY_MIN_BACKOFF_MS;
	while (!signal.aborted) {
		try {
			await probe.health(signal);
			log.info('probe ready', { transport: probe.describe() });
			return;
		} catch (e) {
			if (signal.aborted) return;
			log.warn('waiting for probe', { err: errString(e), retry_in_ms: backoff });
			await sleep(backoff, signal);
			backoff = Math.min(backoff * 2, PROBE_READY_MAX_BACKOFF_MS);
		}
	}
}

// The primary cause was already chosen across all sources by selectPrimary, so
// this just surfaces it. `disks` carries every drive that woke for this pool
// wake (#23).
export function wakeStreamPayload(
	id: number,
	pool: string | null,
	wokenAt: number,
	disks: Array<{ disk_id: number; device: string; label: string | null }>,
	attrs: WakeAttribution[],
) {
	const primary = attrs.find(a => a.is_primary) ?? null;
	return {
		id,
		pool,
		woken_at: wokenAt,
		disks,
		waker_process: primary?.process_name ?? null,
		waker_pid: primary?.pid ?? null,
		container_id: primary?.container_id ?? null,
		container_name: primary?.container_name ?? null,
		attribution_source: primary?.source ?? null,
		attribution_confidence: primary?.confidence ?? null,
	};
}
