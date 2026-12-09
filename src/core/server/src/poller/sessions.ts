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
// Identity is process_name + container + pool + dataset — deliberately not pid
// (smbd forks / transcoder workers would shatter one logical service into many
// rows). Per dataset since #423: one session per pool named only the first
// dataset it saw and credited every other dataset's IO to it.

import type { AttributionGroup } from './attribution/pipeline';
import type { IoSession } from '../db';
import { identityHash } from '../db/identities';

// PoolGroup is one identity's coalesced activity within a single drain tick,
// scoped to the pool it touched. It is the AttributionGroup the reused
// normalize→enrich→group core produces, plus the pool the dataset resolved to.
export type PoolGroup = AttributionGroup & {
	pool: string;
	seconds?: Set<number>;
};

function identityKey(g: {
	process_name: string;
	container_id: string;
	container_name: string;
	pool: string;
	dataset: string | null;
}): string {
	return `${g.process_name}\x1f${g.container_id}\x1f${g.container_name}\x1f${g.pool}\x1f${g.dataset ?? ''}`;
}

export class SessionTable {
	// key → the live (open) session for that identity. A key has at most one open
	// session; finalized sessions leave the table.
	private readonly live = new Map<string, IoSession>();
	private readonly recentSeconds = new Map<string, Set<number>>();

	// gapSeconds: idle gap that closes a session. New IO within the gap extends
	//   the open session; a larger gap finalizes it and starts a new one.
	// maxActivePerSample: caps each active tick's active_seconds contribution so
	//   the duty-cycle figure stays bounded (typically the sample interval).
	constructor(
		private readonly gapSeconds: number,
		private readonly maxActivePerSample: number,
	) {}

	// ingest folds this tick's per-identity activity into the table and returns
	// the sessions that changed (extended, opened, or finalized) for flushing.
	// `nowUnix` finalizes sessions that saw no activity this tick but whose idle
	// gap has now elapsed. The returned objects are the table's own rows (live
	// ones keep being updated in place); flushIoSessions stamps new ids onto them.
	ingest(groups: PoolGroup[], nowUnix: number, throughUnix = 0): IoSession[] {
		const dirty: IoSession[] = [];
		const touched = new Set<string>();

		for (const g of groups) {
			const key = g.seconds ? JSON.stringify([g.pool, identityHash(g.identity)]) : identityKey(g);
			touched.add(key);
			const existing = this.live.get(key);

			if (existing && g.firstUnix - existing.ended_at <= this.gapSeconds) {
				// Extend the open session: same logical run of IO continues.
				existing.ended_at = Math.max(existing.ended_at, g.lastUnix);
				existing.read_count += g.readCount;
				existing.write_count += g.writeCount;
				existing.sample_count += 1;
				existing.active_seconds += this.activeContribution(g, key);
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
			this.recentSeconds.delete(key);
			const opened = this.open(g, key);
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
				this.recentSeconds.delete(key);
			}
		}
		for (const seconds of this.recentSeconds.values()) {
			for (const second of seconds) {
				if (second < throughUnix) seconds.delete(second);
			}
		}

		return dirty;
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
		this.recentSeconds.clear();
		return closed;
	}

	// openCount is the number of live sessions — expected to stay in the tens
	// because identity collapses pid fan-out.
	openCount(): number {
		return this.live.size;
	}

	private open(g: PoolGroup, key: string): IoSession {
		return {
			id: null,
			process_name: g.process_name,
			container_id: g.container_id,
			container_name: g.container_name,
			pool: g.pool,
			dataset: g.dataset,
			started_at: g.firstUnix,
			ended_at: g.lastUnix,
			read_count: g.readCount,
			write_count: g.writeCount,
			sample_count: 1,
			active_seconds: this.activeContribution(g, key),
			open: true,
			identity: g.identity,
			...(g.seconds && { capture_kind: 'ebpf_activity' }),
		};
	}

	// activeContribution estimates the active time a single drain tick represents
	// for an identity: the span of its events this tick, floored at 1s (any
	// activity counts) and capped so a backlog drain can't inflate the duty cycle.
	// Summed across ticks this distinguishes a 30s-ping trickle from a constant
	// hammer without storing high-resolution data.
	private activeContribution(g: PoolGroup, key: string): number {
		if (g.seconds) {
			const seen = this.recentSeconds.get(key) ?? new Set<number>();
			const size = seen.size;
			for (const second of g.seconds) seen.add(second);
			this.recentSeconds.set(key, seen);
			return seen.size - size;
		}
		const span = Math.max(0, g.lastUnix - g.firstUnix);
		return Math.min(Math.max(span, 1), this.maxActivePerSample);
	}
}
