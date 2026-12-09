// In-memory activity-session table for continuous IO attribution (issue #84).
//
// A wake event is a single labelled instant (activity crossed a power-state
// threshold); an io_session is the opposite shape — a ranged interval of IO
// from one identity, coalesced across short idle gaps. The sampler drains the
// probe each tick and folds the new activity into this table, which decides
// when a run of IO extends the current session, opens a new one, or finalizes
// an idle one. Only the rows that changed are returned for flushing, so an idle
// tick touches no DB.
//
// Identity is process_name + container + cgroup + pool + dataset, the group stage's
// key — deliberately not pid (smbd forks / transcoder workers would shatter one
// logical service into many rows). Per dataset since #423: one session per pool
// named only the first dataset it saw and credited every other dataset's IO to it.

import type { TimedGroup } from './attribution/pipeline';
import type { IoSession } from '../db';

// PoolGroup is one identity's coalesced activity within a single drain tick,
// scoped to the pool it touched. It is the TimedGroup the reused
// normalize→enrich→group core produces, plus the pool the dataset resolved to.
export type PoolGroup = TimedGroup & { pool: string };

type Ops<T> = { read: T; write: T; any: T };

type Credit = Ops<number>;

// Seconds older than this behind the newest one counted are forgotten. Drains arrive
// in sequence order, so only a second split across two drains, or a clock step, recurs.
const COUNTED_WINDOW_SECONDS = 600;

type Keyed = {
	process_name: string;
	container_id: string;
	container_name: string;
	pool: string;
	identity?: { cgroupPath: string } | null;
};

function poolKey(g: Keyed): string {
	return `${g.process_name}\x1f${g.container_id}\x1f${g.container_name}\x1f${g.identity?.cgroupPath ?? ''}\x1f${g.pool}`;
}

function identityKey(g: Keyed & { dataset: string | null }): string {
	return `${poolKey(g)}\x1f${g.dataset ?? ''}`;
}

export class SessionTable {
	// key → the live (open) session for that identity. A key has at most one open
	// session; finalized sessions leave the table.
	private readonly live = new Map<string, IoSession>();
	// poolKey → the recent seconds already counted per op, so a second split across
	// two drains counts once. Dropped once no live session shares the key.
	private readonly counted = new Map<string, Ops<Set<number>>>();

	// gapSeconds: idle gap that closes a session. New IO within the gap extends
	// the open session; a larger gap finalizes it and starts a new one.
	constructor(private readonly gapSeconds: number) {}

	// ingest folds this tick's per-identity activity into the table and returns
	// the sessions that changed (extended, opened, or finalized) for flushing.
	// `nowUnix` finalizes sessions that saw no activity this tick but whose idle
	// gap has now elapsed. The returned objects are the table's own rows (live
	// ones keep being updated in place); flushIoSessions stamps new ids onto them.
	ingest(groups: PoolGroup[], nowUnix: number): IoSession[] {
		const dirty: IoSession[] = [];
		const touched = new Set<string>();
		const credits = this.credit(groups);

		for (const g of groups) {
			const c = credits.get(g)!;
			const key = identityKey(g);
			touched.add(key);
			const existing = this.live.get(key);

			if (existing && g.firstUnix - existing.ended_at <= this.gapSeconds) {
				// Extend the open session: same logical run of IO continues.
				existing.ended_at = Math.max(existing.ended_at, g.lastUnix);
				existing.read_seconds += c.read;
				existing.write_seconds += c.write;
				existing.sample_count += 1;
				existing.active_seconds += c.any;
				dirty.push(existing);
				continue;
			}

			// Gap exceeded (or first sighting): finalize any stale open session for
			// this identity, then open a fresh one for the new activity.
			if (existing) {
				existing.open = false;
				dirty.push(existing);
				this.live.delete(key);
			}
			const opened = this.open(g, c);
			this.live.set(key, opened);
			dirty.push(opened);
		}

		// Finalize sessions untouched this tick whose idle gap has elapsed.
		for (const [key, s] of this.live) {
			if (touched.has(key)) continue;
			if (nowUnix - s.ended_at > this.gapSeconds) {
				s.open = false;
				dirty.push(s);
				this.live.delete(key);
			}
		}

		const livePools = new Set([...this.live.values()].map(poolKey));
		for (const key of this.counted.keys()) if (!livePools.has(key)) this.counted.delete(key);

		return dirty;
	}

	// Each second is credited per op to the first of an identity's dataset groups on
	// a pool that saw it, so a pool's sessions sum to its distinct seconds (#646).
	private credit(groups: PoolGroup[]): Map<PoolGroup, Credit> {
		const out = new Map<PoolGroup, Credit>();
		const touched = new Set<Ops<Set<number>>>();
		for (const g of groups) {
			const key = poolKey(g);
			let seen = this.counted.get(key);
			if (!seen) {
				seen = { read: new Set(), write: new Set(), any: new Set() };
				this.counted.set(key, seen);
			}
			touched.add(seen);
			const counted = seen;
			const take = (op: keyof Credit, seconds: Iterable<number>) => {
				let n = 0;
				for (const s of seconds) {
					if (counted[op].has(s)) continue;
					counted[op].add(s);
					n++;
				}
				return n;
			};
			out.set(g, {
				read: take('read', g.readAt),
				write: take('write', g.writeAt),
				any: take('any', [...g.readAt, ...g.writeAt]),
			});
		}
		for (const seen of touched) {
			for (const op of ['read', 'write', 'any'] as const) {
				const newest = Math.max(...seen[op]);
				for (const s of seen[op]) if (s < newest - COUNTED_WINDOW_SECONDS) seen[op].delete(s);
			}
		}
		return out;
	}

	// finalizeAll closes every live session and clears the table, returning the
	// closed rows for a final flush. Used on shutdown and when the feature is
	// toggled off, so no session is left dangling open in memory.
	finalizeAll(): IoSession[] {
		const closed: IoSession[] = [];
		for (const s of this.live.values()) {
			s.open = false;
			closed.push(s);
		}
		this.live.clear();
		this.counted.clear();
		return closed;
	}

	// openCount is the number of live sessions — expected to stay in the tens
	// because identity collapses pid fan-out.
	openCount(): number {
		return this.live.size;
	}

	private open(g: PoolGroup, c: Credit): IoSession {
		return {
			id: null,
			process_name: g.process_name,
			container_id: g.container_id,
			container_name: g.container_name,
			pool: g.pool,
			dataset: g.dataset,
			started_at: g.firstUnix,
			ended_at: g.lastUnix,
			read_seconds: c.read,
			write_seconds: c.write,
			sample_count: 1,
			active_seconds: c.any,
			open: true,
			identity: g.identity,
		};
	}
}
