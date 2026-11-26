import type { Database } from 'bun:sqlite';
import { comparableDrivePower, describeDrive } from '@spinwatch/hdddb';
import {
	type DrivePower,
	type FleetPower,
	normalizeRawPowerState,
	type PowerNow,
	type RawPowerState,
	type Tier,
} from '@spinwatch/shared';
import { observedCoverage } from '../changes/load';
import { getConfig } from '../db/index';
import { PLATTER_BUCKET_SECONDS } from '../db/queries/platterIo';
import { diskAbsenceCutoff, isPresent, probeIsRecordingAt } from '../presence';
import { baseState, type BusyChunk, computePower, type Reading, type Wattage } from './compute';
import { stepEdges } from './edges';
import { withGuesses, withTypicalWattage } from './guess';

const HOUR = 3600;
const NOW_MINUTES = 5;

type Row = { at: number; raw: string; tier: Tier };
const reading = (r: Row): Reading => ({ at: r.at, raw: normalizeRawPowerState(r.raw), tier: r.tier });

function readings(db: Database, diskId: number, from: number, to: number): Reading[] {
	const carry = db
		.prepare(
			`SELECT recorded_at AS at, raw_state AS raw, tier FROM disk_states
        WHERE disk_id = ? AND recorded_at <= ? ORDER BY recorded_at DESC LIMIT 1`,
		)
		.get(diskId, from) as Row | null;
	const rows = db
		.prepare(
			`SELECT recorded_at AS at, raw_state AS raw, tier FROM disk_states
        WHERE disk_id = ? AND recorded_at > ? AND recorded_at < ? ORDER BY recorded_at`,
		)
		.all(diskId, from, to) as Row[];
	return (carry ? [carry, ...rows] : rows).map(reading);
}

function priorAwake(db: Database, diskId: number, from: number): Reading | null {
	const row = db
		.prepare(
			`SELECT recorded_at AS at, raw_state AS raw, tier FROM disk_states
        WHERE disk_id = ? AND recorded_at <= ? AND tier IN ('spinning', 'low_power') ORDER BY recorded_at DESC LIMIT 1`,
		)
		.get(diskId, from) as Row | null;
	return row ? reading(row) : null;
}

// The current hour's row holds only the minutes stored so far, so its chunk ends at now.
function hourly(db: Database, diskId: number, from: number, to: number, now: number): BusyChunk[] {
	const rows = db
		.prepare(
			`SELECT hour_start, io_ticks, measured_seconds FROM platter_busy_hourly
        WHERE disk_id = ? AND hour_start >= ? AND hour_start < ? ORDER BY hour_start`,
		)
		.all(diskId, Math.floor(from / HOUR) * HOUR, to) as {
		hour_start: number;
		io_ticks: number;
		measured_seconds: number;
	}[];
	return rows.map(r => ({
		from: r.hour_start,
		to: Math.max(r.hour_start + 1, Math.min(r.hour_start + HOUR, now)),
		busyMs: r.io_ticks,
		measuredSeconds: r.measured_seconds,
		fine: false,
	}));
}

function minutes(db: Database, diskId: number, from: number, to: number): BusyChunk[] {
	const rows = db
		.prepare(
			`SELECT bucket_start, io_ticks, reset FROM platter_io
        WHERE disk_id = ? AND bucket_start >= ? AND bucket_start < ? ORDER BY bucket_start`,
		)
		.all(diskId, Math.floor(from / PLATTER_BUCKET_SECONDS) * PLATTER_BUCKET_SECONDS, to) as {
		bucket_start: number;
		io_ticks: number;
		reset: number;
	}[];
	return rows.map(r => ({
		from: r.bucket_start,
		to: r.bucket_start + PLATTER_BUCKET_SECONDS,
		busyMs: r.io_ticks,
		measuredSeconds: r.reset ? 0 : PLATTER_BUCKET_SECONDS,
		fine: true,
	}));
}

// Minutes where platter_io still has them, whole hours of the rollup before that.
function busyChunks(db: Database, diskId: number, from: number, to: number, now: number, fine: boolean): BusyChunk[] {
	if (!fine) return hourly(db, diskId, from, to, now);
	const first = (
		db.prepare('SELECT MIN(bucket_start) AS t FROM platter_io WHERE disk_id = ?').get(diskId) as { t: number | null }
	).t;
	const split = first === null ? to : Math.min(to, Math.max(from, Math.ceil(first / HOUR) * HOUR));
	return [
		...(from < split ? hourly(db, diskId, from, split, now) : []),
		...(split < to ? minutes(db, diskId, split, to) : []),
	];
}

function wakes(db: Database, diskId: number, from: number, to: number): number[] {
	return (
		db
			.prepare(
				`SELECT we.woken_at AS t FROM wake_event_disks wed JOIN wake_events we ON we.id = wed.wake_event_id
          WHERE wed.disk_id = ? AND we.woken_at >= ? AND we.woken_at < ?`,
			)
			.all(diskId, from, to) as { t: number }[]
	).map(r => r.t);
}

const NO_READING: PowerNow = { reading: null, since: null, watts: null, lower_bound: false };

// A pulled drive, or any drive while the probe is not recording, has no "now":
// its last stored reading is history, not a draw to add to the fleet.
function liveNow(db: Database, diskId: number, now: number): boolean {
	const config = getConfig(db);
	if (!probeIsRecordingAt(config, now)) return false;
	const row = db.prepare('SELECT last_seen_at FROM disks WHERE id = ?').get(diskId) as {
		last_seen_at: number | null;
	} | null;
	return isPresent(row?.last_seen_at, diskAbsenceCutoff(config, now));
}

function powerNow(
	db: Database,
	diskId: number,
	wattage: Wattage | null,
	now: number,
	typicalStates?: ReadonlySet<RawPowerState>,
): PowerNow {
	if (!liveNow(db, diskId, now)) return NO_READING;
	const last = db
		.prepare(
			'SELECT recorded_at AS at, raw_state AS raw, tier FROM disk_states WHERE disk_id = ? ORDER BY recorded_at DESC LIMIT 1',
		)
		.get(diskId) as Row | null;
	if (!last) return NO_READING;
	const raw = normalizeRawPowerState(last.raw);
	const other = db
		.prepare('SELECT MAX(recorded_at) AS t FROM disk_states WHERE disk_id = ? AND raw_state != ?')
		.get(diskId, last.raw) as { t: number | null };
	const since = (
		db
			.prepare('SELECT MIN(recorded_at) AS t FROM disk_states WHERE disk_id = ? AND recorded_at > ?')
			.get(diskId, other.t ?? -1) as { t: number }
	).t;
	const awake = last.tier === 'spinning' || last.tier === 'low_power';
	const base = awake ? baseState(raw) : raw;
	const baseW = wattage?.[base] ?? null;
	const baseReading: PowerNow = {
		reading: raw,
		since,
		watts: baseW,
		lower_bound: false,
		...(baseW !== null && typicalStates?.has(base) ? { typical: true } : {}),
	};
	if (!awake || baseW === null) return baseReading;
	const recent = db
		.prepare(
			`SELECT COALESCE(SUM(io_ticks), 0) AS busy, COALESCE(SUM(reset = 0), 0) AS n FROM platter_io
        WHERE disk_id = ? AND bucket_start >= ?`,
		)
		.get(diskId, now - (NOW_MINUTES + 2) * PLATTER_BUCKET_SECONDS) as { busy: number; n: number };
	if (recent.n === 0) return { ...baseReading, lower_bound: true };
	const share = Math.min(1, recent.busy / 1000 / (recent.n * PLATTER_BUCKET_SECONDS));
	const activeW = wattage?.ACTIVE ?? null;
	if (share > 0 && activeW === null) return { ...baseReading, lower_bound: true };
	const typical = (share < 1 && baseReading.typical) || (share > 0 && typicalStates?.has('ACTIVE'));
	return {
		reading: raw,
		since,
		watts: baseW + share * ((activeW ?? baseW) - baseW),
		lower_bound: false,
		...(typical ? { typical: true } : {}),
	};
}

function profileOf(db: Database, diskId: number) {
	const disk = db.prepare('SELECT model, last_seen_at FROM disks WHERE id = ?').get(diskId) as {
		model: string | null;
		last_seen_at: number | null;
	} | null;
	if (!disk) return null;
	const variant = describeDrive(disk.model).variant;
	const published = variant?.wattage;
	// Some datasheets give their full-speed idle figure under the named Idle A state.
	const wattage: Wattage | null =
		published?.IDLE === undefined && published?.IDLE_A !== undefined
			? { ...published, IDLE: published.IDLE_A }
			: published && Object.keys(published).length > 0
				? published
				: null;
	return {
		wattage,
		model: disk.model,
		source: wattage ? (variant?.source ?? null) : null,
		lastSeen: disk.last_seen_at,
	};
}

function inputFor(
	db: Database,
	diskId: number,
	from: number,
	to: number,
	now: number,
	fine: boolean,
	lastSeen: number | null,
) {
	return {
		window: { from, to },
		now,
		readings: readings(db, diskId, from, to),
		priorAwake: priorAwake(db, diskId, from),
		covered: observedCoverage(db, from, Math.min(to, now, lastSeen ?? now)).intervals,
		busy: busyChunks(db, diskId, from, to, now, fine),
		wakes: wakes(db, diskId, from, to),
	};
}

const estimatedStates = (estimates: ReturnType<typeof withTypicalWattage> | null) =>
	estimates === null ? undefined : new Set(Object.keys(estimates.details) as RawPowerState[]);

export function drivePower(
	db: Database,
	diskId: number,
	q: { from: number; to: number; edges: number[]; estimate?: boolean },
	now = Math.floor(Date.now() / 1000),
): DrivePower | null {
	const profile = profileOf(db, diskId);
	if (!profile) return null;
	const typical = comparableDrivePower(profile.model);
	const estimates = q.estimate ? withTypicalWattage(profile.wattage, typical) : null;
	const wattage = estimates?.wattage ?? profile.wattage;
	const typicalStates = estimatedStates(estimates);
	const result = computePower({
		...inputFor(db, diskId, q.from, q.to, now, true, profile.lastSeen),
		wattage,
		typicalStates,
		edges: q.edges,
	});
	return {
		disk_id: diskId,
		from: q.from,
		to: q.to,
		wattage_source: profile.source,
		now: powerNow(db, diskId, wattage, now, typicalStates),
		...result,
		levels: withGuesses(result.levels, result.states, typical).map(level =>
			level.watts !== null && typicalStates?.has(level.state)
				? { ...level, typical: true, ...estimates?.details[level.state] }
				: level,
		),
		states: result.states.map(row =>
			row.typical ? { ...row, ...estimates?.details[row.assumed ? baseState(row.reading) : row.priced_as] } : row,
		),
	};
}

// The earliest instant any drive has a reading: where All time starts.
export function firstReading(db: Database, diskId?: number): number | null {
	const row = (
		diskId === undefined
			? db.prepare('SELECT MIN(recorded_at) AS t FROM disk_states').get()
			: db.prepare('SELECT MIN(recorded_at) AS t FROM disk_states WHERE disk_id = ?').get(diskId)
	) as { t: number | null };
	return row.t;
}

export function fleetPower(
	db: Database,
	diskIds: number[],
	q: { from: number; to: number; estimate?: boolean },
	now = Math.floor(Date.now() / 1000),
): FleetPower {
	const dayEnd = Math.ceil(now / HOUR) * HOUR;
	const dayEdges = stepEdges(dayEnd - 24 * HOUR, dayEnd, HOUR);
	const drives = diskIds.flatMap(diskId => {
		const profile = profileOf(db, diskId);
		if (!profile) return [];
		const estimates = q.estimate ? withTypicalWattage(profile.wattage, comparableDrivePower(profile.model)) : null;
		const wattage = estimates?.wattage ?? profile.wattage;
		const typicalStates = estimatedStates(estimates);
		const range = computePower({
			...inputFor(db, diskId, q.from, q.to, now, q.to - q.from <= 24 * HOUR, profile.lastSeen),
			wattage,
			typicalStates,
			edges: [q.from, q.to],
		});
		const day = computePower({
			...inputFor(db, diskId, dayEdges[0]!, dayEdges.at(-1)!, now, true, profile.lastSeen),
			wattage,
			typicalStates,
			edges: dayEdges,
		});
		const t = range.totals;
		return [
			{
				disk_id: diskId,
				now: powerNow(db, diskId, wattage, now, typicalStates),
				totals: {
					used_wh: t.used_wh,
					saved_wh: t.saved_wh,
					no_standby_wh: t.no_standby_wh,
					standby_seconds: t.standby_seconds,
					observed_seconds: t.observed_seconds,
					wakes: t.wakes,
					caveats: t.caveats,
					...(t.typical ? { typical: t.typical } : {}),
				},
				day: day.bins,
			},
		];
	});
	return { from: q.from, to: q.to, drives };
}
