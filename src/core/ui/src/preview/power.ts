import type {
	DriveIo,
	DrivePower,
	FleetPower,
	InspectionDisk,
	PowerBin,
	PowerTotals,
	RawPowerState,
	WattEstimates,
} from '@spinwatch/shared';
import type { ActivitySpan } from '../components/drives/geometry';
import type { WakeEvent } from '../api';
import { DRIVES, HOUR_SEC, NOW_SEC } from './fixtures';

const DAY_SEC = 24 * HOUR_SEC;
const FROM = NOW_SEC - DAY_SEC;
const WATTS = { ACTIVE: 8.1, IDLE_B: 5.3, STANDBY_Z: 0.8 } satisfies Partial<Record<RawPowerState, number>>;
const SPIN_UPS = [4, 9, 16, 23].map(h => FROM + h * HOUR_SEC);
const AWAKE_SEC = 2700;

const asleepAt = (t: number) => !SPIN_UPS.some(at => t >= at && t < at + AWAKE_SEC);

function powerBin(from: number, seconds: number): PowerBin {
	const asleep = asleepAt(from);
	const busy = asleep ? 0 : seconds * 0.25;
	const awake = asleep ? 0 : seconds - busy;
	const standby = asleep ? seconds : 0;
	const used_wh = (busy * WATTS.ACTIVE + awake * WATTS.IDLE_B + standby * WATTS.STANDBY_Z) / 3600;
	const no_standby_wh = (busy * WATTS.ACTIVE + (awake + standby) * WATTS.IDLE_B) / 3600;
	return {
		from,
		to: from + seconds,
		seconds: { busy, awake, low_power: 0, standby, unobserved: 0 },
		used_wh,
		no_standby_wh,
		avg_w: (used_wh * 3600) / seconds,
		no_standby_avg_w: (no_standby_wh * 3600) / seconds,
		wakes: SPIN_UPS.includes(from) ? 1 : 0,
		by_state: asleep ? { STANDBY_Z: standby } : { ACTIVE: busy, IDLE_B: awake },
	};
}

const bins = (seconds: number) =>
	Array.from({ length: DAY_SEC / seconds }, (_, i) => powerBin(FROM + i * seconds, seconds));
const sum = (rows: PowerBin[], pick: (b: PowerBin) => number) => rows.reduce((n, b) => n + pick(b), 0);

const BINS = bins(900);
const busy = sum(BINS, b => b.seconds.busy);
const awake = sum(BINS, b => b.seconds.awake);
const standby = sum(BINS, b => b.seconds.standby);
const used_wh = sum(BINS, b => b.used_wh!);
const no_standby_wh = sum(BINS, b => b.no_standby_wh!);

const TOTALS: PowerTotals = {
	observed_seconds: DAY_SEC,
	unobserved_seconds: 0,
	busy_seconds: busy,
	standby_seconds: standby,
	standby_periods: SPIN_UPS.length + 1,
	longest_standby_seconds: 7 * HOUR_SEC - AWAKE_SEC,
	wakes: SPIN_UPS.length,
	used_wh,
	no_standby_wh,
	saved_wh: no_standby_wh - used_wh,
	saved_pct: 1 - used_wh / no_standby_wh,
	avg_w: used_wh / 24,
	timer_tail: { seconds: 1800, wh: (1800 * WATTS.IDLE_B) / 3600, periods: SPIN_UPS.length },
	baseline: { state: 'IDLE_B', watts: WATTS.IDLE_B },
	unpriced: [],
	caveats: [],
};

const NOW_AWAKE = { reading: 'ACTIVE' as const, since: NOW_SEC - HOUR_SEC, watts: 5.9, lower_bound: false };
const NOW_ASLEEP = { reading: 'STANDBY_Z' as const, since: NOW_SEC - 2 * HOUR_SEC, watts: 0.8, lower_bound: false };

const stateRow = (state: keyof typeof WATTS, seconds: number) => ({
	reading: state === 'IDLE_B' ? ('ACTIVE' as const) : state,
	priced_as: state,
	tier: state === 'STANDBY_Z' ? ('sleep' as const) : ('spinning' as const),
	split: state !== 'STANDBY_Z',
	assumed: false,
	seconds,
	watts: WATTS[state],
	wh: (seconds * WATTS[state]) / 3600,
});

export const DRIVE_POWER: DrivePower = {
	disk_id: 1,
	from: FROM,
	to: NOW_SEC,
	wattage_source: 'datasheet',
	levels: (['ACTIVE', 'IDLE_B', 'STANDBY_Z'] as const).map(state => ({ state, watts: WATTS[state], used: true })),
	now: NOW_AWAKE,
	totals: TOTALS,
	states: [stateRow('STANDBY_Z', standby), stateRow('IDLE_B', awake), stateRow('ACTIVE', busy)],
	bins: BINS,
};

export const FLEET_POWER: FleetPower = {
	from: FROM,
	to: NOW_SEC,
	drives: DRIVES.map(d => ({
		disk_id: d.id,
		now: d.current_tier === 'sleep' ? NOW_ASLEEP : NOW_AWAKE,
		totals: TOTALS,
		day: bins(HOUR_SEC),
	})),
};

export const DRIVE_ACTIVITY: ActivitySpan[] = SPIN_UPS.map((at, i) => ({
	name: ['rsync', 'smbd', 'restic', 'smbd'][i]!,
	from: at,
	to: at + 1500,
}));

export const DRIVE_WAKES: WakeEvent[] = SPIN_UPS.map((at, i) => ({
	id: i + 1,
	pool: 'tank',
	woken_at: at,
	disks: [{ disk_id: 1, device: '/dev/sda', label: 'tank-1' }],
	waker_pid: null,
	waker_process: DRIVE_ACTIVITY[i]!.name,
	container_id: null,
	container_name: null,
	container_image: null,
	compose_project: null,
	compose_service: null,
	attribution_source: 'disk_read',
	attribution_status: 'confirmed',
	attribution_confidence: 'high',
	identity_id: 101 + i,
}));

const EDGES = Array.from({ length: 25 }, (_, i) => FROM + i * HOUR_SEC);
const ioRow = (id: number, name: string, seconds: number, wakes: number, hours: number[]) => ({
	key: `i:${id}`,
	name,
	identity_id: id,
	active_seconds: seconds,
	reads: seconds * 3,
	writes: seconds,
	sessions: hours.length,
	wakes,
	read_misses: wakes,
	likely_writers: 0,
	txg_contributors: 0,
	last_seen: NOW_SEC - HOUR_SEC,
	bins: EDGES.slice(1).map((_, h) => (hours.includes(h) ? seconds / hours.length : 0)),
});

export const DRIVE_IO: DriveIo = {
	pool: 'tank',
	from: FROM,
	to: NOW_SEC,
	edges: EDGES,
	processes: [
		ioRow(103, 'restic', 1500, 1, [16]),
		ioRow(102, 'smbd', 900, 2, [9, 23]),
		{ ...ioRow(101, 'rsync', 300, 1, [4]), read_misses: 0, likely_writers: 1 },
	],
	others: { processes: 2, active_seconds: 40, wakes: 0 },
};

export const INSPECTION: InspectionDisk = {
	disk_id: 1,
	name: 'tank-1',
	model: 'WDC WD4003FFBX',
	tier: 'spinning',
	checks: [
		{
			id: 'smart_poll',
			input: 'Drive polling',
			issues: [],
			verdict: 'flag',
			summary: 'Something reads this drive every 5 minutes, which restarts its standby timer.',
			facts: [
				{ label: 'Interval', value: '5 min' },
				{ label: 'Standby timer', value: '30 min' },
			],
			alerts: [],
			remedy: { text: 'Apply the TrueNAS drivetemp patch.', to: '/changes', link: 'Patches' },
		},
		{
			id: 'sleep',
			input: 'Standby share (state history)',
			issues: [],
			verdict: 'ok',
			summary: 'In standby 88% of the last 24h; 5 standby periods.',
			facts: [{ label: 'Standby, last 24h', value: '88%' }],
			alerts: [],
		},
		{
			id: 'power_config',
			input: 'Power configuration',
			issues: [],
			verdict: 'info',
			summary: 'TrueNAS asks for standby after 30 minutes.',
			facts: [
				{ group: 'TrueNAS', label: 'HDD Standby', value: '30 min' },
				{ group: 'TrueNAS', label: 'APM', value: '1' },
				{ group: 'Drive', label: 'Standby Z timer', value: '30 min' },
			],
			alerts: [],
		},
	],
	changes: [{ marker_id: 1, at: NOW_SEC - 6 * HOUR_SEC, label: 'Moved an app dataset onto tank' }],
};

export const ESTIMATES: WattEstimates[string] = {
	IDLE_C: { watts: 2.8, basis: 'Global IDLE_C median, scaled from this model’s IDLE.' },
};
