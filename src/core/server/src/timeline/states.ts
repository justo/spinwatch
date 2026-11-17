import type { Database } from 'bun:sqlite';
import { POWER_STATES, rawToTimelineState } from '@spinwatch/shared';
import type { StatesTile, StatesTileDisk, Tier } from '@spinwatch/shared';
import { getSessions } from '../db/queries/timeline';

export const TILE_ROW_CAP = 5000;

export const STATE_CODES: string[] = POWER_STATES.map(s => s.key);
const CODE = new Map(STATE_CODES.map((k, i) => [k, i]));
const codeOf = (row: Row): number => CODE.get(rawToTimelineState(row.raw_state, row.tier))!;

export interface StateTilesQuery {
	diskIds: number[];
	from: number;
	to: number;
	tile: number;
}

// A monitor whose heartbeat is this recent is still watching: its open session
// covers through the tile, or the state at `now` would always read unknown, the
// heartbeat being a few seconds behind any reader.
export interface Liveness {
	now: number;
	graceSeconds: number;
}

type Row = { raw_state: string; tier: Tier; recorded_at: number };

// One ordered scan per disk across the whole run. Each tile's `start` is the state
// the scan holds on entering it, so only the first tile pays the carry-in lookup,
// and rows past a tile's cap still advance it: the next tile's `start` stays true.
export function queryStateTiles(db: Database, q: StateTilesQuery, live?: Liveness): StatesTile[] {
	const count = (q.to - q.from) / q.tile;
	const tiles: StatesTile[] = Array.from({ length: count }, (_, i) => ({
		from: q.from + i * q.tile,
		coverage: [],
		disks: {},
	}));

	const carryIn = db.prepare(
		'SELECT raw_state, tier FROM disk_states WHERE disk_id = ? AND recorded_at < ? ORDER BY recorded_at DESC, id DESC LIMIT 1',
	);
	const rows = db.prepare(
		'SELECT raw_state, tier, recorded_at FROM disk_states WHERE disk_id = ? AND recorded_at >= ? AND recorded_at < ? ORDER BY recorded_at, id',
	);

	for (const diskId of q.diskIds) {
		const anchor = carryIn.get(diskId, q.from) as Row | null;
		let held: number | null = anchor ? codeOf(anchor) : null;
		let index = 0;
		let cur: StatesTileDisk = { start: held, t: [], s: [], truncated: false };
		tiles[0]!.disks[diskId] = cur;

		for (const row of rows.iterate(diskId, q.from, q.to) as Iterable<Row>) {
			const at = Math.floor((row.recorded_at - q.from) / q.tile);
			while (index < at) {
				index++;
				cur = { start: held, t: [], s: [], truncated: false };
				tiles[index]!.disks[diskId] = cur;
			}
			const code = codeOf(row);
			if (code === held) continue;
			held = code;
			if (cur.t.length >= TILE_ROW_CAP) {
				cur.truncated = true;
				continue;
			}
			cur.t.push(row.recorded_at - tiles[index]!.from);
			cur.s.push(code);
		}
		while (index < count - 1) {
			index++;
			tiles[index]!.disks[diskId] = { start: held, t: [], s: [], truncated: false };
		}
	}

	// A tile that has not begun holds no history: a carried state there is a forecast (#524).
	const begun = live === undefined ? tiles : tiles.filter(tile => tile.from <= live.now);
	for (const tile of tiles.slice(begun.length)) {
		for (const diskId of q.diskIds) tile.disks[diskId] = { start: null, t: [], s: [], truncated: false };
	}

	for (const session of getSessions(db, q.from, q.to)) {
		const watching =
			live !== undefined && session.ended_at === null && live.now - session.last_seen_at <= live.graceSeconds;
		const end = watching ? Infinity : session.effective_end;
		for (const tile of begun) {
			const a = Math.max(session.started_at, tile.from);
			const b = Math.min(end, tile.from + q.tile);
			if (b > a) tile.coverage.push([a - tile.from, b - tile.from]);
		}
	}
	return tiles;
}
