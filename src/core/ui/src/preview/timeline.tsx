import { useEffect } from 'react';
import type {
	ChangeMarker,
	TimelineBar,
	TimelineMaintenanceEvent,
	TimelineProcessEvent,
	TimelineSegment,
	TimelineWake,
} from '@spinwatch/shared';
import type { Disk } from '../api';
import { IdentityPanel } from '../components/IdentityPanel';
import { PoolTimelinePanel, type PoolTimelinePanelProps } from '../components/timeline/PoolTimelinePanel';
import { TimelineGroupProvider } from '../components/timeline/TimelineGroupProvider';
import { seriesFromSegments } from '../components/timeline/lib/stateSeries';
import { HOUR } from '../components/timeline/lib/timeWindow';
import { makeDisk } from '../test/diskFixture';
import { useStore } from '../store';
import { NOW, POOL2_DRIVES, TANK_DRIVES } from './fixtures';

const seg = (fromH: number, toH: number | null, state: string): TimelineSegment => ({
	startedAt: NOW - fromH * HOUR,
	endedAt: toH === null ? null : NOW - toH * HOUR,
	state,
});
// Every power state, a gap in the record and a live tail.
const SEGMENTS_A = [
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
const SEGMENTS_B = [
	seg(24, 16, 'sleep'),
	seg(16, 15.5, 'active'),
	seg(15.5, 8, 'idle'),
	seg(8, 7.5, 'active'),
	seg(7.5, 2, 'sleep'),
	seg(2, null, 'idle'),
];

// One identity per process name, as real data has (#78), so selecting one bar lights up its other runs (#171).
const identityFor = (process: string): number => 100 + ([...process].reduce((a, c) => a + c.charCodeAt(0), 0) % 50);

const proc = (
	id: number,
	pool: string,
	fromH: number,
	toH: number,
	process: string,
	more: Partial<TimelineProcessEvent> = {},
): TimelineProcessEvent => ({
	id,
	pool,
	process,
	rawProcess: null,
	knownCause: null,
	identityId: identityFor(process),
	containerName: null,
	containerImage: null,
	composeProject: null,
	composeService: null,
	dataset: pool,
	startedAt: NOW - fromH * HOUR,
	endedAt: NOW - toH * HOUR,
	activeSeconds: Math.round((fromH - toH) * 3600 * 0.4),
	readCount: id * 137,
	writeCount: id * 19,
	open: toH === 0,
	wokeDisk: false,
	...more,
});

const TANK_ACTIVITY = [
	proc(1, 'tank', 20, 19.4, 'rsync', { wokeDisk: true }),
	proc(2, 'tank', 19.6, 19, 'smbd', { containerName: 'files' }),
	proc(3, 'tank', 6, 5.3, 'middlewared', { rawProcess: 'asyncio_loop' }),
	proc(4, 'tank', 5.6, 4.8, 'zfs-recv', { containerName: 'backup', wokeDisk: true }),
	proc(5, 'tank', 1, 0, 'syncthing', {
		wokeDisk: true,
		containerName: 'ix-syncthing-syncthing-1',
		containerImage: 'syncthing/syncthing:2.1.2',
		composeProject: 'ix-syncthing',
		composeService: 'syncthing',
	}),
];
const POOL2_ACTIVITY = [
	proc(11, 'pool2', 16, 15.4, 'restic', { containerName: 'backup', wokeDisk: true }),
	proc(12, 'pool2', 8, 7.3, 'postgres', { containerName: 'db', wokeDisk: true }),
	proc(13, 'pool2', 2, 0, 'nextcloud', { containerName: 'cloud' }),
];

function lcg(seed: number): () => number {
	let s = seed;
	return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}

// 420 short sessions in bursts: the crowding the process track's lane budget and clustering exist for.
const DENSE_PROCS = ['smbd', 'nfsd', 'postgres', 'restic', 'syncthing', 'plexmediaserver', 'zfs-recv', 'rsync'];
const DENSE_ACTIVITY = (() => {
	const rand = lcg(20260729);
	const out = [proc(999, 'dense', 9, 6.2, 'zpool')];
	for (let i = 0; i < 420; i++) {
		const from = 23.5 - Math.floor(rand() * 7) * 3.2 - rand() * 2.6;
		const process = DENSE_PROCS[Math.floor(rand() * DENSE_PROCS.length)]!;
		out.push(proc(1000 + i, 'dense', from, from - (0.4 + rand() * 6) / 60, process));
	}
	return out;
})();

// About 40 spin-ups of 5 to 15 minutes. At 30D each is under a pixel wide, and none may vanish.
const DENSE_SEGMENTS = (() => {
	const rand = lcg(4711);
	const out: TimelineSegment[] = [];
	let cursor = 24;
	for (let i = 0; i < 40; i++) {
		const wake = cursor - (0.15 + rand() * 0.45);
		const park = wake - (5 + rand() * 10) / 60;
		if (park <= 0) break;
		out.push(seg(cursor, wake, 'sleep'), seg(wake, park, rand() > 0.7 ? 'idle' : 'active'));
		cursor = park;
	}
	out.push(seg(cursor, null, 'sleep'));
	return out;
})();
const DENSE_DRIVES = [makeDisk({ id: 4, device: '/dev/sdd', pool: 'dense', serial: 'PREVIEW-DENSE' })];

const maint = (id: number, fromH: number, toH: number | null, operation: string): TimelineMaintenanceEvent => ({
	kind: 'maintenance',
	id,
	pool: 'maintenance',
	operation,
	startedAt: NOW - fromH * HOUR,
	endedAt: toH === null ? null : NOW - toH * HOUR,
	open: toH === null,
	wokeDisk: operation === 'resilver',
});
const MAINTENANCE: TimelineBar[] = [maint(1, 20, 14, 'resilver'), maint(2, 3, null, 'scrub'), ...TANK_ACTIVITY];

const STRESS = Array.from({ length: 12 }, (_, i) => {
	const pool = `stress-${i}`;
	return { pool, drives: [makeDisk({ id: 100 + i, device: `/dev/sd${i}`, pool, serial: pool })] };
});

const wakesOf = (diskId: number, pool: string, segments: TimelineSegment[]): TimelineWake[] =>
	segments.flatMap((s, i) =>
		(s.state === 'active' || s.state === 'idle') && segments[i - 1]?.state === 'sleep'
			? [{ id: diskId * 1000 + i, woken_at: Math.floor(s.startedAt / 1000), pool, disk_ids: [diskId] }]
			: [],
	);

const MARKER: ChangeMarker = {
	id: 1,
	at: Math.floor((NOW - 6 * HOUR) / 1000),
	kind: 'operator',
	source: 'operator',
	scope: { type: 'pool', pool: 'tank' },
	label: 'Moved an app dataset onto tank',
	detail: null,
	created_at: NOW / 1000,
};

const A = seriesFromSegments(SEGMENTS_A);
const B = seriesFromSegments(SEGMENTS_B);

// The panels only read the store, so one seed serves every card. A pool name is the key for its activity.
export const TIMELINE_STATE = {
	stateSeries: {
		'PREVIEW-SDA': A,
		'PREVIEW-SDB': B,
		'PREVIEW-SDC': B,
		'PREVIEW-DENSE': seriesFromSegments(DENSE_SEGMENTS),
		...Object.fromEntries(STRESS.map((s, i) => [s.pool, i % 2 ? B : A])),
	},
	activityByPool: {
		tank: TANK_ACTIVITY,
		pool2: POOL2_ACTIVITY,
		dense: DENSE_ACTIVITY,
		maintenance: MAINTENANCE,
		...Object.fromEntries(STRESS.map((s, i) => [s.pool, i % 2 ? POOL2_ACTIVITY : TANK_ACTIVITY])),
	},
	wakes: {
		range: { start: 0, end: Infinity },
		events: [
			...wakesOf(1, 'tank', SEGMENTS_A),
			...wakesOf(2, 'tank', SEGMENTS_B),
			...wakesOf(3, 'pool2', SEGMENTS_B),
			...wakesOf(4, 'dense', DENSE_SEGMENTS),
			...wakesOf(1, 'maintenance', SEGMENTS_A).map(w => ({ ...w, id: -w.id })),
		],
	},
	changeMarkers: [MARKER],
};

function Panel(props: Omit<PoolTimelinePanelProps, 'now'>) {
	return (
		<div style={{ width: 880 }}>
			<PoolTimelinePanel now={NOW} {...props} />
		</div>
	);
}

function Group({ group, pools }: { group: string; pools: { pool: string; drives: Disk[] }[] }) {
	return (
		<div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
			<TimelineGroupProvider>
				{pools.map(p => (
					<Panel key={p.pool} group={group} {...p} />
				))}
			</TimelineGroupProvider>
		</div>
	);
}

// The detail panel shows one selection for the whole app, so the gallery has one card for it.
function MaintenanceDetail() {
	useEffect(() => {
		useStore.getState().openMaintenance({
			pool: 'tank',
			operation: 'resilver',
			startedAt: NOW - 20 * HOUR,
			endedAt: NOW - 14 * HOUR,
			wokeDisk: true,
		});
		return () => useStore.getState().closeIdentity();
	}, []);
	return <IdentityPanel />;
}

const FAULTED = TANK_DRIVES.map((d, i) => ({ ...d, vdev_state: ['FAULTED', 'DEGRADED'][i] }));

export const timelineCards = {
	collapsed: <Panel pool="tank" drives={TANK_DRIVES} group="preview-collapsed" />,
	expanded: <Panel pool="tank" drives={TANK_DRIVES} group="preview-expanded" defaultOpen />,
	group: (
		<Group
			group="preview-group"
			pools={[
				{ pool: 'tank', drives: TANK_DRIVES },
				{ pool: 'pool2', drives: POOL2_DRIVES },
			]}
		/>
	),
	dense: <Panel pool="dense" drives={DENSE_DRIVES} group="preview-dense" defaultOpen />,
	stress: <Group group="preview-stress" pools={STRESS} />,
	vdev: <Panel pool="tank" drives={FAULTED} group="preview-vdev" defaultOpen />,
	unknownPool: <Panel pool="unknown" label="Unknown" isPool={false} drives={POOL2_DRIVES} group="preview-unknown" />,
	maintenance: <Panel pool="maintenance" label="tank" drives={TANK_DRIVES} group="preview-maintenance" />,
	maintenanceDetail: <MaintenanceDetail />,
};
