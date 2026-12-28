import type { Database } from 'bun:sqlite';
import type { TierReading } from './disks';
import { PLATTER_BUCKET_SECONDS, type PlatterMinute } from './platterIo';

// The reads behind the early-standby row. Kept apart from `platterMinutes` and
// `tierHistory`, which the 30-second alert pass also runs.

// `transfer`: it moved data, rather than only accruing `io_ticks`.
export type RecordedMinute = PlatterMinute & { transfer: boolean };
export type StateReading = TierReading & { raw: string };

type MinuteRow = [number, number, number, number, number, number, number];

const SLICE_SECONDS = 3 * 3600;

export const yieldToEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));

// A range of the primary key, so rows arrive in time order with no sort step.
export const EVIDENCE_MINUTES_SQL = `
  SELECT bucket_start, disk_id, reset, reads + writes + sectors_read + sectors_written, io_ticks,
         sampled_from, sampled_to
    FROM platter_io
   WHERE bucket_start >= ? AND bucket_start < ? AND disk_id IN (SELECT value FROM json_each(?))
   ORDER BY bucket_start`;

// Each drive's minutes in time order. Yields between slices, so a week of a large pool never holds the event loop.
export async function evidenceMinutes(
	db: Database,
	window: { from: number; to: number },
	diskIds: number[],
): Promise<Map<number, RecordedMinute[]>> {
	const out = new Map<number, RecordedMinute[]>(diskIds.map(id => [id, []]));
	const ids = JSON.stringify(diskIds);
	const query = db.query(EVIDENCE_MINUTES_SQL);
	// One sample covers every drive, so drives doing the same in a minute share its object.
	const shared: (RecordedMinute | undefined)[] = [];
	for (let from = window.from; from < window.to; from += SLICE_SECONDS) {
		const rows = query.values(from, Math.min(from + SLICE_SECONDS, window.to), ids) as MinuteRow[];
		for (const [start, diskId, reset, moved, ticks, sampledFrom, sampledTo] of rows) {
			const kind = reset ? 3 : moved > 0 ? 2 : ticks > 0 ? 1 : 0;
			let minute = shared[kind];
			if (minute?.start !== start || minute.from !== sampledFrom || minute.to !== sampledTo) {
				const activity = kind === 3 ? 'reset' : kind > 0 ? 'io' : 'idle';
				minute = { start, from: sampledFrom, to: sampledTo, activity, transfer: kind === 2 };
				shared[kind] = minute;
			}
			out.get(diskId)!.push(minute);
		}
		await yieldToEventLoop();
	}
	return out;
}

export function firstPlatterMinute(db: Database): number | null {
	return (db.query('SELECT MIN(bucket_start) AS at FROM platter_io').get() as { at: number | null }).at;
}

// The transition log over (from, to), led by the reading in force at `from`.
export function stateReadings(db: Database, diskId: number, from: number, to: number): StateReading[] {
	const carry = db
		.query(
			'SELECT recorded_at AS at, tier, raw_state AS raw FROM disk_states WHERE disk_id = ? AND recorded_at <= ? ORDER BY recorded_at DESC LIMIT 1',
		)
		.get(diskId, from) as StateReading | null;
	const rows = db
		.query(
			'SELECT recorded_at AS at, tier, raw_state AS raw FROM disk_states WHERE disk_id = ? AND recorded_at > ? AND recorded_at < ? ORDER BY recorded_at',
		)
		.all(diskId, from, to) as StateReading[];
	return carry ? [carry, ...rows] : rows;
}
