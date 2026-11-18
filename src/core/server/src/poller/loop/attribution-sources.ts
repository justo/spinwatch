import type { ProbeClient } from '../probe-client';
import type { WakeAttribution } from '../../db';
import type { AttributionHealth } from '../attribution-health';
import { buildAttributions } from '../attribution';
import { buildZfsAttributions } from '../attribution/causes/zfs';
import { buildTxgAttributions } from '../attribution/causes/txg';
import { buildJournalAttributions } from '../attribution/causes/journal';
import { buildSnapshotAttributions } from '../attribution/causes/snapshot';
import { errString, type Logger } from '../../log';
import { unixSeconds } from './util';

// Each source is best-effort and independent: a probe endpoint that fails
// contributes nothing rather than failing the wake, and records the failure so
// the attribution_failing rule can see a persistent outage (#124).
async function fromSource<Raw>(
	kind: Parameters<AttributionHealth['record']>[0],
	endpoint: string,
	fetch: () => Promise<Raw[]>,
	build: (raw: Raw[]) => WakeAttribution[],
	ctx: { signal: AbortSignal; log: Logger; health: AttributionHealth },
): Promise<WakeAttribution[]> {
	let raw: Raw[];
	try {
		raw = await fetch();
	} catch (e) {
		if (!ctx.signal.aborted) {
			ctx.log.warn(`probe ${endpoint} failed; ${kind} attribution skipped`, { err: errString(e) });
			ctx.health.record(kind, false);
		}
		return [];
	}
	ctx.health.record(kind, true);
	try {
		return build(raw);
	} catch (e) {
		ctx.log.warn(`probe ${endpoint} returned unusable data; ${kind} attribution skipped`, { err: errString(e) });
		return [];
	}
}

export type SourceContext = {
	probe: ProbeClient;
	wakeAt: Date;
	windowSeconds: number;
	pool: string | null;
	signal: AbortSignal;
	log: Logger;
	health: AttributionHealth;
};

// Watch paths belonging to `pool`, per the probe's mountpoint → dataset table.
// Falls back to every path when the table cannot place any of them, so a stale
// table costs precision rather than the whole attribution.
export function poolWatchPaths(
	watchPaths: string[],
	pool: string | null,
	mountTable: Record<string, string>,
): string[] {
	if (!pool) return watchPaths;
	const scoped = watchPaths.filter(p => {
		const dataset = mountTable[p];
		return dataset ? dataset.split('/')[0] === pool : false;
	});
	return scoped.length > 0 ? scoped : watchPaths;
}

export function fetchFileAttributions(
	ctx: SourceContext,
	watchPaths: string[],
	opts: { highThresholdSeconds: number; mountTable: Record<string, string> },
): Promise<WakeAttribution[]> {
	if (watchPaths.length === 0) return Promise.resolve([]);
	const paths = poolWatchPaths(watchPaths, ctx.pool, opts.mountTable);
	return fromSource(
		'file',
		'/events/query',
		() => ctx.probe.eventsQuery(unixSeconds(ctx.wakeAt), ctx.windowSeconds, paths, ctx.signal),
		events => buildAttributions(events, ctx.wakeAt, ctx.windowSeconds, ctx.pool, opts),
		ctx,
	);
}

// ZFS maintenance and txg syncs are pool-scoped, so a pool-less drive has
// nothing to ask about.
export function fetchZfsAttributions(ctx: SourceContext): Promise<WakeAttribution[]> {
	if (!ctx.pool) return Promise.resolve([]);
	const pool = ctx.pool;
	return fromSource(
		'zfs',
		'/zfs/activity',
		() => ctx.probe.zfsActivity(unixSeconds(ctx.wakeAt), ctx.windowSeconds, pool, ctx.signal),
		activities => buildZfsAttributions(activities, ctx.wakeAt, pool, ctx.windowSeconds),
		ctx,
	);
}

export function fetchTxgAttributions(ctx: SourceContext): Promise<WakeAttribution[]> {
	if (!ctx.pool) return Promise.resolve([]);
	const pool = ctx.pool;
	return fromSource(
		'txg',
		'/zfs/txgs',
		() => ctx.probe.zfsTxgs(unixSeconds(ctx.wakeAt), ctx.windowSeconds, pool, ctx.signal),
		samples => buildTxgAttributions(samples, ctx.wakeAt, pool, ctx.windowSeconds),
		ctx,
	);
}

// Kept off attribution health: it shares the zfs follower, and two sources
// recording one counter would reset each other's failures (#338).
export async function fetchSnapshotAttributions(ctx: SourceContext): Promise<WakeAttribution[]> {
	if (!ctx.pool) return [];
	try {
		const batches = await ctx.probe.zfsSnapshots(unixSeconds(ctx.wakeAt), ctx.windowSeconds, ctx.pool, ctx.signal);
		return buildSnapshotAttributions(batches, ctx.wakeAt, ctx.pool, ctx.windowSeconds);
	} catch (e) {
		if (!ctx.signal.aborted)
			ctx.log.warn('probe /zfs/snapshots failed; snapshot attribution skipped', { err: errString(e) });
		return [];
	}
}

// Host-wide rather than pool-scoped — journald has no notion of a pool — but
// tagged with the wake's pool for grouping.
export function fetchJournalAttributions(ctx: SourceContext): Promise<WakeAttribution[]> {
	return fromSource(
		'journal',
		'/journal/query',
		() => ctx.probe.journalEntries(unixSeconds(ctx.wakeAt), ctx.windowSeconds, ctx.signal),
		entries => buildJournalAttributions(entries, ctx.wakeAt, ctx.pool, ctx.windowSeconds),
		ctx,
	);
}
