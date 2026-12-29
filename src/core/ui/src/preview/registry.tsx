// Component preview registry for the design → code loop. Each entry renders one
// app component in isolation, keyed to match a design card in the bundle's
// manifest (preview/<key>.html). `scripts/design/screenshots.ts <key>` captures
// the element tagged `data-shot="<key>"` here next to the design original, so drift
// is visible side-by-side. Add an entry per component as you bring it onto the
// design system — this is preview scaffolding, not production wiring.
import { useEffect, useLayoutEffect, type ReactNode } from 'react';
import type {
	DriveProfile,
	TimelineSegment,
	TimelineProcessEvent,
	TimelineBar,
	TimelineMaintenanceEvent,
	TimelineWake,
} from '@spinwatch/shared';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Card } from '../components/ui/Card';
import { StatPill } from '../components/ui/StatPill';
import { AlertList } from '../components/AlertList';
import { DatabaseCard } from '../components/DatabaseCard';
import { ChangesPanel } from '../components/settings/ChangesPanel';
import { describeEdit } from '../components/settings/changes';
import { RemedyCard } from '../components/RemedyCard';
import { remedyFixture } from '../test/remedyFixture';
import { IdentityPanel } from '../components/IdentityPanel';
import { AuthProvider } from '../hooks/useAuth';
import { DriveTimelinePanel } from '../components/timeline/DriveTimelinePanel';
import { seriesFromSegments } from '../components/timeline/lib/stateSeries';
import type { HeldWakes } from '../components/timeline/lib/wakes';
import { PoolTimelinePanel } from '../components/timeline/PoolTimelinePanel';
import { TimelineGroupProvider } from '../components/timeline/TimelineGroupProvider';
import { HOUR } from '../components/timeline/lib/timeWindow';
import { useStore } from '../store';
import { ChangeComparisonView } from '../components/changes/ChangeComparisonView';
import { improvementComparison } from '../components/changes/fixtures';
import type { Disk, Alert } from '../api';

// Deterministic 24h history exercising every power state, for the panel preview.
const DTP_NOW = Date.UTC(2026, 4, 31, 14, 32); // fixed wall clock → stable screenshots
const DTP_WINDOW = { start: DTP_NOW - 24 * HOUR, end: DTP_NOW };
const DTP_SERIAL = 'PREVIEW-SDA';
const seg = (fromH: number, toH: number | null, state: string): TimelineSegment => ({
	startedAt: DTP_NOW - fromH * HOUR,
	endedAt: toH === null ? null : DTP_NOW - toH * HOUR,
	state,
});
const DTP_SEGMENTS: TimelineSegment[] = [
	seg(24, 20, 'sleep'),
	seg(20, 19.5, 'active'),
	seg(19.5, 19, 'idle'),
	seg(19, 12, 'sleep'),
	seg(12, 11, 'unknown'),
	seg(11, 6, 'sleep'),
	seg(6, 5.5, 'standby'),
	seg(5.5, 1, 'sleep'),
	seg(1, null, 'active'),
];

// One identity per process name, which is how real data behaves — several runs
// of one program normalise onto a single attribution_identities row (#78) — and
// what lets the preview exercise the selection highlight, which lights up every
// run of the identity clicked rather than the one bar (#171).
const identityFor = (process: string): number => 100 + ([...process].reduce((a, c) => a + c.charCodeAt(0), 0) % 50);

// Pool-grained IO sessions feeding the activity sparkline + process track. A few
// overlap so lane packing and concurrency intensity are both exercised.
const proc = (
	id: number,
	fromH: number,
	toH: number,
	process: string,
	container: string | null,
	wokeDisk = false,
	rawProcess: string | null = null,
	// Compose identity (#172) when the container belongs to an app. Left null on
	// most fixtures on purpose: a container started outside compose is the other
	// real case, and the track has to render both.
	compose: { project: string; service: string; image: string } | null = null,
): TimelineProcessEvent => ({
	id,
	pool: 'tank',
	process,
	rawProcess,
	knownCause: null,
	identityId: identityFor(process),
	containerName: container,
	containerImage: compose?.image ?? null,
	composeProject: compose?.project ?? null,
	composeService: compose?.service ?? null,
	dataset: container ? `tank/${container}` : 'tank',
	startedAt: DTP_NOW - fromH * HOUR,
	endedAt: DTP_NOW - toH * HOUR,
	activeSeconds: Math.round((fromH - toH) * 3600 * 0.4),
	readCount: id * 137,
	writeCount: id * 19,
	open: toH === 0,
	wokeDisk,
});
// `wokeDisk` is served by the API (queryIoSessions joins the session to the wake
// it caused); the fixture states it directly, at the spin-ups above.
const DTP_ACTIVITY: TimelineProcessEvent[] = [
	proc(1, 20, 19.4, 'rsync', null, true),
	proc(2, 19.6, 19, 'smbd', 'pool2-app'),
	// Renamed by the knowledge base — the preview should show both the display
	// name and the comm the host actually reports (#78).
	proc(3, 6, 5.3, 'middlewared', null, false, 'asyncio_loop'),
	proc(4, 5.6, 4.8, 'zfs-recv', 'backup', true),
	proc(5, 1, 0, 'syncthing', 'syncthing', true, null, {
		project: 'ix-syncthing',
		service: 'syncthing',
		image: 'syncthing/syncthing:2.1.2',
	}),
];

const DTP_GROUP = 'preview';

function DriveTimelinePanelPreview() {
	// Seed the fixture + group view before first paint so the panel renders bands.
	useLayoutEffect(() => {
		useStore.setState(s => ({
			wakes: PREVIEW_WAKES,
			stateSeries: { ...s.stateSeries, [DTP_SERIAL]: seriesFromSegments(DTP_SEGMENTS) },
			activityByPool: { ...s.activityByPool, tank: DTP_ACTIVITY },
			views: {
				...s.views,
				[DTP_GROUP]: { ...DTP_WINDOW, preset: '24h', hoverTime: null, hoverOrigin: null, follow: false },
			},
		}));
	}, []);
	return (
		<div style={{ width: 880 }}>
			<DriveTimelinePanel
				diskId={1}
				serial={DTP_SERIAL}
				dev="/dev/sda"
				pool="tank"
				model="WDC WD4003FFBX"
				size="3.6T"
				group={DTP_GROUP}
				now={DTP_NOW}
				activePreset="24h"
			/>
		</div>
	);
}

// Two panels in one group, to verify cross-panel sync: zoom/pan/hover (via the
// shared store view) and drag (via the imperative TimelineGroupProvider) mirror
// across both. The second drive lives on its own pool with its own activity so
// each panel paints distinct tracks while sharing one time window.
const DTP_SERIAL_B = 'PREVIEW-SDB';
const DTP_SEGMENTS_B: TimelineSegment[] = [
	seg(24, 16, 'sleep'),
	seg(16, 15.5, 'active'),
	seg(15.5, 8, 'idle'),
	seg(8, 7.5, 'active'),
	seg(7.5, 2, 'sleep'),
	seg(2, null, 'idle'),
];
const procB = (
	id: number,
	fromH: number,
	toH: number,
	process: string,
	container: string | null,
	wokeDisk = false,
	rawProcess: string | null = null,
	// Compose identity (#172) when the container belongs to an app. Left null on
	// most fixtures on purpose: a container started outside compose is the other
	// real case, and the track has to render both.
	compose: { project: string; service: string; image: string } | null = null,
): TimelineProcessEvent => ({
	id,
	pool: 'pool2',
	process,
	rawProcess,
	knownCause: null,
	identityId: identityFor(process),
	containerName: container,
	containerImage: compose?.image ?? null,
	composeProject: compose?.project ?? null,
	composeService: compose?.service ?? null,
	dataset: container ? `pool2/${container}` : 'pool2',
	startedAt: DTP_NOW - fromH * HOUR,
	endedAt: DTP_NOW - toH * HOUR,
	activeSeconds: Math.round((fromH - toH) * 3600 * 0.4),
	readCount: id * 53,
	writeCount: id * 11,
	open: toH === 0,
	wokeDisk,
});
const DTP_ACTIVITY_B: TimelineProcessEvent[] = [
	procB(11, 16, 15.4, 'restic', 'backup', true),
	procB(12, 8, 7.3, 'postgres', 'db', true),
	procB(13, 2, 0, 'nextcloud', 'cloud'),
];

const DTP_COMPARE_GROUP = 'preview-compare';
const DTP_COMPARE_WINDOW = { start: DTP_NOW - 24 * HOUR, end: DTP_NOW };

function DriveTimelineGroupPreview() {
	useLayoutEffect(() => {
		useStore.setState(s => ({
			wakes: PREVIEW_WAKES,
			stateSeries: {
				...s.stateSeries,
				[DTP_SERIAL]: seriesFromSegments(DTP_SEGMENTS),
				[DTP_SERIAL_B]: seriesFromSegments(DTP_SEGMENTS_B),
			},
			activityByPool: { ...s.activityByPool, tank: DTP_ACTIVITY, pool2: DTP_ACTIVITY_B },
			views: {
				...s.views,
				[DTP_COMPARE_GROUP]: {
					...DTP_COMPARE_WINDOW,
					preset: '24h',
					hoverTime: null,
					hoverOrigin: null,
					follow: false,
				},
			},
		}));
	}, []);
	return (
		<div style={{ width: 880, display: 'flex', flexDirection: 'column', gap: 10 }}>
			<TimelineGroupProvider>
				<DriveTimelinePanel
					diskId={1}
					serial={DTP_SERIAL}
					dev="/dev/sda"
					pool="tank"
					model="WDC WD4003FFBX"
					size="3.6T"
					group={DTP_COMPARE_GROUP}
					now={DTP_NOW}
					activePreset="24h"
				/>
				<DriveTimelinePanel
					diskId={2}
					serial={DTP_SERIAL_B}
					dev="/dev/sdb"
					pool="pool2"
					model="ST4000VN008"
					size="3.6T"
					group={DTP_COMPARE_GROUP}
					now={DTP_NOW}
					activePreset="24h"
				/>
			</TimelineGroupProvider>
		</div>
	);
}

// 30 panels in one group — the §1 worst case. Used to eyeball the Phase 4
// checkpoint: scroll and watch off-screen panels collapse to placeholders
// (virtualization, §1.4), and confirm hover/drag stay cheap with the whole stack
// synced. Alternates the two fixtures so each panel paints real bands.
const DTP_STRESS_GROUP = 'preview-stress';
const STRESS_N = 30;
const stressDrives = Array.from({ length: STRESS_N }, (_, i) => ({
	serial: `PREVIEW-S${String(i).padStart(2, '0')}`,
	dev: `/dev/sd${String.fromCharCode(97 + (i % 26))}`,
	pool: i % 2 ? 'pool2' : 'tank',
	segments: i % 2 ? DTP_SEGMENTS_B : DTP_SEGMENTS,
}));

function DriveTimelineStressPreview() {
	useLayoutEffect(() => {
		useStore.setState(s => ({
			wakes: PREVIEW_WAKES,
			stateSeries: {
				...s.stateSeries,
				...Object.fromEntries(stressDrives.map(d => [d.serial, seriesFromSegments(d.segments)])),
			},
			activityByPool: { ...s.activityByPool, tank: DTP_ACTIVITY, pool2: DTP_ACTIVITY_B },
			views: {
				...s.views,
				[DTP_STRESS_GROUP]: { ...DTP_COMPARE_WINDOW, preset: '24h', hoverTime: null, hoverOrigin: null, follow: false },
			},
		}));
	}, []);
	return (
		<div style={{ width: 880, display: 'flex', flexDirection: 'column', gap: 10 }}>
			<TimelineGroupProvider>
				{stressDrives.map(d => (
					<DriveTimelinePanel
						key={d.serial}
						diskId={d.pool === 'tank' ? 1 : 2}
						serial={d.serial}
						dev={d.dev}
						pool={d.pool}
						size="3.6T"
						group={DTP_STRESS_GROUP}
						now={DTP_NOW}
						activePreset="24h"
					/>
				))}
			</TimelineGroupProvider>
		</div>
	);
}

// ── Dense activity (the crowding case) ──
// A busy pool: hundreds of short IO sessions, many concurrent, over the same 24h
// window. This is what a real NAS with chatty containers looks like, and it's the
// fixture the process track's lane budget + pixel clustering exist for. Rendered
// one-session-per-bar it degrades into an unreadable smear of overlapping dots.
const DTP_DENSE_GROUP = 'preview-dense';
const DENSE_POOL = 'pool3';
const DENSE_SERIAL = 'PREVIEW-DENSE';
const DENSE_PROCS = ['smbd', 'nfsd', 'postgres', 'restic', 'syncthing', 'plexmediaserver', 'zfs-recv', 'rsync'];
const DENSE_CONTAINERS = [null, 'db', 'proxy', 'backup', 'cloud'];

// Deterministic pseudo-random so the fixture (and its visual baseline) is stable.
function lcg(seed: number): () => number {
	let s = seed;
	return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}

const DTP_DENSE_ACTIVITY: TimelineProcessEvent[] = (() => {
	const rand = lcg(20260729);
	const out: TimelineProcessEvent[] = [];
	for (let i = 0; i < 420; i++) {
		// Cluster starts around a handful of busy periods so the window has both
		// dead air and pile-ups, rather than a uniform wash.
		const burst = Math.floor(rand() * 7);
		const startedAt = DTP_NOW - (23.5 - burst * 3.2 - rand() * 2.6) * HOUR;
		const durMs = (0.4 + rand() * 6) * 60_000; // 24s … 6.4min
		const open = i === 0;
		out.push({
			id: 1000 + i,
			pool: DENSE_POOL,
			process: DENSE_PROCS[Math.floor(rand() * DENSE_PROCS.length)],
			rawProcess: null,
			knownCause: null,
			identityId: null,
			containerName: DENSE_CONTAINERS[Math.floor(rand() * DENSE_CONTAINERS.length)],
			containerImage: null,
			composeProject: null,
			composeService: null,
			dataset: DENSE_POOL,
			startedAt,
			endedAt: startedAt + durMs,
			activeSeconds: Math.round(durMs / 1000),
			readCount: Math.round(rand() * 4000),
			writeCount: Math.round(rand() * 900),
			open,
		});
	}
	// One long-running session so clusters and real bars coexist.
	out.push({
		id: 999,
		pool: DENSE_POOL,
		process: 'scrub',
		rawProcess: null,
		knownCause: null,
		identityId: identityFor('scrub'),
		containerName: null,
		containerImage: null,
		composeProject: null,
		composeService: null,
		dataset: DENSE_POOL,
		startedAt: DTP_NOW - 9 * HOUR,
		endedAt: DTP_NOW - 6.2 * HOUR,
		activeSeconds: 10080,
		readCount: 812_000,
		writeCount: 40,
		open: false,
	});
	return out;
})();

// A drive that is woken constantly by the chatter above: ~40 short spin-ups over
// the window. At 24H each is only a few pixels; at 30D each is sub-pixel, which is
// exactly what quantizeBands' rescue pass exists to keep visible. This is the
// fixture for "no spin-up may silently vanish", and for eyeballing that no seams
// open between adjacent bands while zooming.
const DTP_DENSE_SEGMENTS: TimelineSegment[] = (() => {
	const rand = lcg(4711);
	const out: TimelineSegment[] = [];
	let cursor = DTP_NOW - 24 * HOUR;
	for (let i = 0; i < 40; i++) {
		const wakeAt = cursor + (0.15 + rand() * 0.45) * HOUR;
		// 5min is TrueNAS's shortest configurable HDD Standby, so a woken drive
		// cannot re-park sooner than that — the realistic floor on a spin-up.
		const wakeMs = (5 + rand() * 10) * 60_000;
		if (wakeAt + wakeMs >= DTP_NOW) break;
		out.push({ startedAt: cursor, endedAt: wakeAt, state: 'sleep' });
		out.push({ startedAt: wakeAt, endedAt: wakeAt + wakeMs, state: rand() > 0.7 ? 'idle' : 'active' });
		cursor = wakeAt + wakeMs;
	}
	out.push({ startedAt: cursor, endedAt: null, state: 'sleep' });
	return out;
})();

// One recorded wake per spin-up from sleep, as the poller would have stored them.
const wakesOf = (diskId: number, pool: string, segments: TimelineSegment[]): TimelineWake[] =>
	segments.flatMap((s, i) =>
		(s.state === 'active' || s.state === 'idle') && segments[i - 1]?.state === 'sleep'
			? [{ id: diskId * 1000 + i, woken_at: Math.floor(s.startedAt / 1000), pool, disk_ids: [diskId] }]
			: [],
	);
const PREVIEW_WAKES: HeldWakes = {
	range: { start: 0, end: Infinity },
	events: [
		...wakesOf(1, 'tank', DTP_SEGMENTS),
		...wakesOf(2, 'tank', DTP_SEGMENTS_B),
		...wakesOf(3, DENSE_POOL, DTP_DENSE_SEGMENTS),
	],
};

function DriveTimelineDensePreview() {
	useLayoutEffect(() => {
		useStore.setState(s => ({
			wakes: PREVIEW_WAKES,
			stateSeries: { ...s.stateSeries, [DENSE_SERIAL]: seriesFromSegments(DTP_DENSE_SEGMENTS) },
			activityByPool: { ...s.activityByPool, [DENSE_POOL]: DTP_DENSE_ACTIVITY },
			views: {
				...s.views,
				[DTP_DENSE_GROUP]: { ...DTP_WINDOW, preset: '24h', hoverTime: null, hoverOrigin: null, follow: false },
			},
		}));
	}, []);
	return (
		<div style={{ width: 880 }}>
			<DriveTimelinePanel
				diskId={3}
				serial={DENSE_SERIAL}
				dev="/dev/sdc"
				pool={DENSE_POOL}
				model="ST4000VN008"
				size="3.6T"
				group={DTP_DENSE_GROUP}
				now={DTP_NOW}
				activePreset="24h"
			/>
		</div>
	);
}

// ── Pool → disk drill-down (PoolTimelinePanel) ──
// A pool rendered in the refined multi-track style: aggregated PROCESSES · ACTIVITY
// · POWER over the whole pool, header click expands into a thin POWER bar per disk.
const POOL_GROUP = 'preview-pool';
const PREVIEW_PROFILE: DriveProfile = {
	name: 'Western Digital Red Pro',
	match: 'WDC WD[0-9]+FFBX-.*',
	generic: false,
	researched: true,
	power_mgmt: 'epc',
	tip: null,
	states: [
		{ state: 'ACTIVE', tier: 'spinning', source: 'researched' },
		{ state: 'IDLE_B', tier: 'spinning', source: 'researched' },
		{ state: 'IDLE_C', tier: 'low_power', source: 'researched' },
		{ state: 'STANDBY_Z', tier: 'sleep', source: 'researched' },
	],
	variant: null,
};
const POOL_DRIVES: Disk[] = [
	{
		id: 1,
		device: '/dev/sda',
		label: null,
		pool: 'tank',
		model: 'WDC WD4003FFBX',
		serial: DTP_SERIAL,
		spec_id: null,
		current_raw_state: 'ACTIVE',
		observed_states: ['ACTIVE', 'STANDBY_Z'],
		current_tier: 'spinning',
		last_state_change: null,
		last_seen_at: null,
		present: true,
		wake_count_24h: 0,
		wake_count_7d: 0,
		profile: PREVIEW_PROFILE,
	},
	{
		id: 2,
		device: '/dev/sdb',
		label: null,
		pool: 'tank',
		model: 'ST4000VN008',
		serial: DTP_SERIAL_B,
		spec_id: null,
		current_raw_state: 'STANDBY',
		current_tier: 'sleep',
		last_state_change: null,
		last_seen_at: null,
		present: true,
		wake_count_24h: 0,
		wake_count_7d: 0,
		profile: PREVIEW_PROFILE,
	},
];

function PoolTimelinePanelPreview({ open }: { open: boolean }) {
	useLayoutEffect(() => {
		useStore.setState(s => ({
			wakes: PREVIEW_WAKES,
			stateSeries: {
				...s.stateSeries,
				[DTP_SERIAL]: seriesFromSegments(DTP_SEGMENTS),
				[DTP_SERIAL_B]: seriesFromSegments(DTP_SEGMENTS_B),
			},
			activityByPool: { ...s.activityByPool, tank: DTP_ACTIVITY },
			changeMarkers: [
				{
					id: 1,
					at: Math.floor((DTP_NOW - 6 * HOUR) / 1000),
					kind: 'operator',
					source: 'operator',
					scope: { type: 'pool', pool: 'tank' },
					label: 'Moved an app dataset onto tank',
					detail: null,
					created_at: Math.floor(DTP_NOW / 1000),
				},
			],
			views: {
				...s.views,
				[POOL_GROUP]: { ...DTP_WINDOW, preset: '24h', hoverTime: null, hoverOrigin: null, follow: false },
			},
		}));
	}, []);
	return (
		<div style={{ width: 880 }}>
			<PoolTimelinePanel
				pool="tank"
				type="raidz2"
				drives={POOL_DRIVES}
				group={POOL_GROUP}
				now={DTP_NOW}
				activePreset="24h"
				defaultOpen={open}
			/>
		</div>
	);
}

// ── ZFS vdev state (#209) ──
// A drive ZFS is unhappy about. The tint has to keep *both* readings legible:
// lightness still says when the drive was spinning, hue says not to trust it
// while it did. Shot as three panels so the ramps sit side by side — a critical
// drive, a degraded one, and a healthy one for the baseline they must not
// swallow.
const VDEV_GROUP = 'preview-vdev';
const VDEV_CASES = [
	{
		serial: DTP_SERIAL,
		dev: '/dev/sda',
		state: 'FAULTED',
		note: 'too many errors',
		read: 86,
		write: 0,
		cksum: 23,
	},
	{ serial: DTP_SERIAL_B, dev: '/dev/sdb', state: 'DEGRADED', note: null, read: 0, write: 0, cksum: 4 },
	{ serial: DTP_SERIAL, dev: '/dev/sdc', state: 'ONLINE', note: null, read: 0, write: 0, cksum: 0 },
];

function VdevStatePreview() {
	useLayoutEffect(() => {
		useStore.setState(s => ({
			wakes: PREVIEW_WAKES,
			stateSeries: {
				...s.stateSeries,
				[DTP_SERIAL]: seriesFromSegments(DTP_SEGMENTS),
				[DTP_SERIAL_B]: seriesFromSegments(DTP_SEGMENTS_B),
			},
			activityByPool: { ...s.activityByPool, tank: DTP_ACTIVITY },
			views: {
				...s.views,
				[VDEV_GROUP]: { ...DTP_WINDOW, preset: '24h', hoverTime: null, hoverOrigin: null, follow: false },
			},
		}));
	}, []);
	return (
		<div style={{ width: 880, display: 'flex', flexDirection: 'column', gap: 10 }}>
			<TimelineGroupProvider>
				{VDEV_CASES.map(c => (
					<DriveTimelinePanel
						key={c.dev}
						diskId={c.serial === DTP_SERIAL ? 1 : 2}
						serial={c.serial}
						dev={c.dev}
						pool="tank"
						model="WDC WD4003FFBX"
						size="3.6T"
						vdevState={c.state}
						vdevNote={c.note}
						vdevRead={c.read}
						vdevWrite={c.write}
						vdevCksum={c.cksum}
						group={VDEV_GROUP}
						now={DTP_NOW}
						activePreset="24h"
					/>
				))}
			</TimelineGroupProvider>
		</div>
	);
}

// The pool card for a DEGRADED pool: the pool row tints from the pool's own
// `state:` line, while each member grades itself from its own leaf state — so
// the one drive that actually failed still stands out against its healthy
// siblings instead of a wall of uniform red.
const VDEV_POOL_GROUP = 'preview-vdev-pool';
const VDEV_POOL_DRIVES: Disk[] = POOL_DRIVES.map((d, i) =>
	i === 0
		? { ...d, vdev_state: 'FAULTED', vdev_note: 'too many errors', vdev_read: 86, vdev_write: 0, vdev_cksum: 23 }
		: { ...d, vdev_state: 'ONLINE', vdev_note: null, vdev_read: 0, vdev_write: 0, vdev_cksum: 0 },
);

function VdevPoolPreview() {
	useLayoutEffect(() => {
		useStore.setState(s => ({
			wakes: PREVIEW_WAKES,
			stateSeries: {
				...s.stateSeries,
				[DTP_SERIAL]: seriesFromSegments(DTP_SEGMENTS),
				[DTP_SERIAL_B]: seriesFromSegments(DTP_SEGMENTS_B),
			},
			activityByPool: { ...s.activityByPool, tank: DTP_ACTIVITY },
			views: {
				...s.views,
				[VDEV_POOL_GROUP]: { ...DTP_WINDOW, preset: '24h', hoverTime: null, hoverOrigin: null, follow: false },
			},
		}));
	}, []);
	return (
		<div style={{ width: 880 }}>
			<PoolTimelinePanel
				pool="tank"
				type="raidz2"
				drives={VDEV_POOL_DRIVES}
				health="DEGRADED"
				statusText="One or more devices are faulted in response to persistent errors."
				group={VDEV_POOL_GROUP}
				now={DTP_NOW}
				activePreset="24h"
				defaultOpen
			/>
		</div>
	);
}

// ── ZFS maintenance on the process track (#210) ──
// A scrub or resilver has no PID and touches no files, so nothing in the process
// pipeline can produce a bar for it — yet it is what kept every drive in the pool
// spinning for six hours. These share the process lane because "what kept my disk
// awake" is one question, and sit in pinned lanes above it because a six-hour span
// would otherwise hold a fifth of the lane budget for the whole window.
const MAINT_GROUP = 'preview-maintenance';

const maint = (
	id: number,
	fromH: number,
	toH: number | null,
	operation: string,
	wokeDisk = false,
): TimelineMaintenanceEvent => ({
	kind: 'maintenance',
	id,
	pool: 'tank',
	operation,
	startedAt: DTP_NOW - fromH * HOUR,
	endedAt: toH === null ? null : DTP_NOW - toH * HOUR,
	open: toH === null,
	wokeDisk,
});

// A finished resilver that did the waking, and a scrub still running. Both green,
// because they are not processes; the resilver takes the orange rim, because
// "woke disk" has to mean the same thing here as on the session bars beneath it.
const MAINT_BARS: TimelineBar[] = [maint(1, 20, 14, 'resilver', true), maint(2, 3, null, 'scrub'), ...DTP_ACTIVITY];

function MaintenanceTrackPreview() {
	useLayoutEffect(() => {
		useStore.setState(s => ({
			wakes: PREVIEW_WAKES,
			stateSeries: { ...s.stateSeries, [DTP_SERIAL]: seriesFromSegments(DTP_SEGMENTS) },
			activityByPool: { ...s.activityByPool, tank: MAINT_BARS },
			views: {
				...s.views,
				[MAINT_GROUP]: { ...DTP_WINDOW, preset: '24h', hoverTime: null, hoverOrigin: null, follow: false },
			},
		}));
	}, []);
	return (
		<div style={{ width: 880 }}>
			<DriveTimelinePanel
				diskId={1}
				serial={DTP_SERIAL}
				dev="/dev/sda"
				pool="tank"
				model="WDC WD4003FFBX"
				size="3.6T"
				group={MAINT_GROUP}
				now={DTP_NOW}
				activePreset="24h"
			/>
		</div>
	);
}

// The detail panel's maintenance variant. The shell is the same one an identity
// opens — focus return, Escape, the drawer chrome — and only the body differs,
// which is the whole reason the selection became a union rather than a second
// panel. No Recognition section: there is nothing to recognise.
function MaintenancePanelPreview() {
	useEffect(() => {
		useStore.getState().openMaintenance({
			pool: 'tank',
			operation: 'resilver',
			startedAt: DTP_NOW - 20 * HOUR,
			endedAt: DTP_NOW - 14 * HOUR,
			wokeDisk: true,
		});
		return () => useStore.getState().closeIdentity();
	}, []);
	return (
		// The transform makes this box the drawer's containing block. Without it the
		// fixed drawer covers the right of every card and swallows e2e pointer input.
		<div style={{ width: 880, minHeight: 420, position: 'relative', transform: 'translateZ(0)', overflow: 'hidden' }}>
			<IdentityPanel />
		</div>
	);
}

// AlertList reads from the store; seed representative alerts so the design preview
// isn't empty. Preview-only scaffolding — not production data.
const SAMPLE_ALERTS: Alert[] = [
	{
		id: 1,
		key: 'drive_never_sleeps:1',
		rule: 'drive_never_sleeps',
		severity: 'warn',
		title: 'tank-1 stopped sleeping after restart',
		detail: 'On TrueNAS, HDD standby (hdparm -S) does not persist across reboots — re-check the HDD Standby setting.',
		context: null,
		raised_at: Math.floor(Date.now() / 1000) - 14 * 60,
		updated_at: Math.floor(Date.now() / 1000) - 14 * 60,
		acked_at: null,
		cleared_at: null,
	},
	{
		id: 2,
		key: 'topology_change:tank',
		rule: 'topology_change',
		severity: 'critical',
		title: 'Pool monitoring stopped: tank',
		detail: 'A drive changed identity under a live device path.',
		context: null,
		raised_at: Math.floor(Date.now() / 1000) - 60 * 60,
		updated_at: Math.floor(Date.now() / 1000) - 60 * 60,
		acked_at: null,
		cleared_at: null,
	},
];

function AlertsPreview() {
	useEffect(() => {
		useStore.getState().setAlerts(SAMPLE_ALERTS);
	}, []);
	return <AlertList />;
}

// The database card reads auth status to decide whether its operations are
// available. There is no backend in component mode, so AuthProvider's fetch
// fails and it falls back to "auth on, not signed in" — which is the state the
// card should be shot in: available, not locked.
function DatabasePreview() {
	return (
		<div style={{ width: 620 }}>
			<AuthProvider>
				<DatabaseCard />
			</AuthProvider>
		</div>
	);
}

export interface PreviewEntry {
	key: string;
	label: string;
	node: ReactNode;
}

const row: React.CSSProperties = { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' };

export const registry: PreviewEntry[] = [
	{
		key: 'badges',
		label: 'Badges',
		node: (
			<div style={row}>
				<Badge tone="ok">online</Badge>
				<Badge tone="warn">standby</Badge>
				<Badge tone="alert">error</Badge>
				<Badge tone="info">scrub</Badge>
				<Badge>idle</Badge>
			</div>
		),
	},
	{
		key: 'buttons',
		label: 'Buttons',
		node: (
			<div style={row}>
				<Button variant="primary">Wake pool</Button>
				<Button variant="secondary">Poll now</Button>
				<Button variant="ghost">Cancel</Button>
			</div>
		),
	},
	{
		key: 'card',
		label: 'Card',
		node: (
			<Card title="POOL · tank" meta="DEGRADED" accent>
				<div style={{ display: 'flex', gap: 24 }}>
					<StatPill label="Drives" value="012" />
					<StatPill label="Wakes 24h" value="312" tone="warn" />
					<StatPill label="Alerts" value="001" tone="alert" />
				</div>
			</Card>
		),
	},
	{
		key: 'alerts',
		label: 'Alerts',
		node: <AlertsPreview />,
	},
	{
		key: 'drive-timeline-panel',
		label: 'Drive timeline panel',
		node: <DriveTimelinePanelPreview />,
	},
	{
		key: 'drive-timeline-group',
		label: 'Drive timeline group (2 panels · synced)',
		node: <DriveTimelineGroupPreview />,
	},
	{
		key: 'drive-timeline-dense',
		label: 'Drive timeline (dense — 400+ events)',
		node: <DriveTimelineDensePreview />,
	},
	{
		key: 'drive-timeline-stress',
		label: 'Drive timeline group (30 panels · virtualization stress)',
		node: <DriveTimelineStressPreview />,
	},
	{
		key: 'vdev-state-drives',
		label: 'Drive timeline · ZFS vdev state (faulted · degraded · online)',
		node: <VdevStatePreview />,
	},
	{
		key: 'vdev-state-pool',
		label: 'Pool timeline · DEGRADED pool with one faulted member',
		node: <VdevPoolPreview />,
	},
	{
		key: 'maintenance-track',
		label: 'Process track · ZFS maintenance (pinned lanes · one woke the disk)',
		node: <MaintenanceTrackPreview />,
	},
	{
		key: 'maintenance-panel',
		label: 'Detail panel · ZFS maintenance variant',
		node: <MaintenancePanelPreview />,
	},
	{
		key: 'pool-collapsed',
		label: 'Pool timeline · collapsed (aggregate)',
		node: <PoolTimelinePanelPreview open={false} />,
	},
	{
		key: 'pool-expanded',
		label: 'Pool timeline · expanded (per-disk drill-down)',
		node: <PoolTimelinePanelPreview open={true} />,
	},
	{
		key: 'change-comparison',
		label: 'Change marker · before/after (clear improvement, capped by a neighbouring change)',
		node: (
			<div style={{ width: 760 }}>
				<ChangeComparisonView comparison={improvementComparison()} />
			</div>
		),
	},
	{
		key: 'change-comparison-short',
		label: 'Change marker · before/after (under a day old)',
		node: (
			<div style={{ width: 760 }}>
				<ChangeComparisonView
					comparison={{ ...improvementComparison(), short: true, window_seconds: 6 * 3600, limited_by: ['now'] }}
				/>
			</div>
		),
	},
	{
		key: 'database',
		label: 'Settings · database',
		node: <DatabasePreview />,
	},
	{
		key: 'settings-changes',
		label: 'Settings · changes panel (unsaved, applied, waiting and failed)',
		node: (
			<div style={{ width: 300 }}>
				<ChangesPanel
					keyState="idle"
					notificationsUnsaved={false}
					unsaved={[describeEdit('poll_interval_seconds', '30', '60')]}
					saving={false}
					saveError="offline"
					lastSaved={null}
					changes={[
						{
							id: 'enhanced-tracing',
							label: 'Enhanced tracing',
							value: 'on',
							anchor: 'enhanced-tracing',
							state: 'applied',
						},
						{
							id: 'log-level:probe',
							label: 'Probe log level',
							value: 'debug',
							anchor: 'logging',
							state: 'waiting',
							note: 'the probe is not answering',
						},
						{
							id: 'pool:tank',
							label: 'Pool tank',
							value: 'not monitored',
							anchor: 'pools',
							state: 'failed',
							note: 'offline',
						},
					]}
					onSave={() => {}}
					onDiscard={() => {}}
					onClear={() => {}}
				/>
			</div>
		),
	},
	{
		key: 'remedy-offered',
		label: 'Patches · remedy observed on a drive',
		node: <RemedyCard remedy={remedyFixture()} />,
	},
	{
		key: 'remedy-not-offered',
		label: 'Patches · remedy not yet observed on a drive',
		node: (
			<RemedyCard
				remedy={remedyFixture({
					offered: false,
					not_offered: 'SpinWatch has not yet observed a drive’s idle timer being reset.',
					evidence: [],
				})}
			/>
		),
	},
];
