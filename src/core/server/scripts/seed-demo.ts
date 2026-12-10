// Seed a demo SpinWatch database for local dev, screenshots and manual QA — no
// probe or NAS required. Everything here is fictional example data.
//
//   DB_PATH=./demo.db bun run scripts/seed-demo.ts   # from src/core/server
//   task server:seed                                 # writes ./demo.db
//
// Each fixture below exists to make one edge case visible in QA; the comment on
// it names which. Re-running recreates the target file from scratch, and it
// refuses to touch the production default path.
import { existsSync, rmSync } from 'node:fs';
import {
	openDb,
	registerDisk,
	insertState,
	insertWake,
	raiseAlert,
	flushIoSessions,
	getDiskIdByDevice,
} from '../src/db/index';
import { recordMarker, standbyMarkerLabel } from '../src/db/queries/changeMarkers';
import { insertWakeSmbSample } from '../src/db/queries/smbSessions';
import { PLATTER_BUCKET_SECONDS, insertPlatterIo, type PlatterIoBucket } from '../src/db/queries/platterIo';
import type { IoSession } from '../src/db/index';
import type { IdentityFields } from '../src/db/identities';
import { upsertConfig } from '../src/db/queries/config';
import { createAdminAccount } from '../src/db/queries/adminAccount';
import { savePlatformCredential } from '../src/db/queries/platformCredential';
import { readRegistry, reconcileScheduledTasks } from '../src/db/queries/scheduledTasks';
import { readJobs, upsertJobs } from '../src/db/queries/middlewareJobs';
import { SMART_TEST_PROCESS } from '../src/schedules/smartTest';
import { setKbState, KB_SIGNATURE_FINGERPRINT, KB_CONTENT_FINGERPRINT } from '../src/db/queries/kbState';
import { runAlertRules } from '../src/poller/alerts/engine';
import { recordRemedyStatuses } from '../src/poller/loop/remedy-status';
import { upsertIdentity } from '../src/db/identities';
import { selectPrimary } from '../src/poller/attribution/stages/selectPrimary';
import { buildCaptureAttribution } from '../src/poller/attribution/ebpf';
import {
	signatureFingerprint,
	contentFingerprint,
	guidance,
	guidanceContentHash,
} from '../src/poller/attribution/knowledge/registry';

const PROD_PATH = '/data/spinwatch.db';
const path = process.env.DB_PATH ?? './demo.db';

if (path === PROD_PATH) {
	console.error(`refusing to seed the production path ${PROD_PATH}; set DB_PATH to a demo file`);
	process.exit(1);
}

// Fresh file each run so the demo is deterministic.
for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) rmSync(f);

const db = openDb(path);
const now = Math.floor(Date.now() / 1000);
const H = 3600;

// Full daemon coverage across the window so state bars aren't 'nodata'.
db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(now - 25 * H, now);
// Every tick read /drives, on a probe already sending only CHECK POWER MODE (#409).
db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(now - 25 * H, now);
db.prepare("INSERT INTO config (key, value) VALUES ('power_poll_since', ?)").run(String(now - 48 * H));

// `pool: null` is the "Unknown" bucket — a disk registered with no pool, which
// only a pre-#387 probe reading a DEVICES allowlist could report.
const disks: { device: string; label: string; pool: string | null; model: string; serial?: string }[] = [
	{ device: '/dev/sda', label: 'tank-1', pool: 'tank', model: 'ST16000NM001G-2KK103' },
	{ device: '/dev/sdb', label: 'tank-2', pool: 'tank', model: 'ST16000NM001G-2KK103' },
	{ device: '/dev/sdc', label: 'tank-3', pool: 'tank', model: 'ST16000NM001G-2KK103' },
	{ device: '/dev/sdd', label: 'backup-1', pool: 'backup', model: 'HGST HDN726060ALE614' },
	{ device: '/dev/sde', label: 'spare-1', pool: null, model: 'WDC WD80EFAX-68KNBN0' },
	// Pulled mid-window (#286). Its membership stays open — nothing closes one on
	// departure — so every surface still lists it, and `present` is the only
	// thing that stops it being drawn as whatever state it was last seen in.
	{ device: '/dev/sdf', label: 'tank-4', pool: 'tank', model: 'ST16000NM001G-2KK103' },
	// A native SAS drive (#356): the probe reads no power state from it, so the
	// pool it sits in must never read as asleep.
	{ device: '/dev/sdg', label: 'tank-5', pool: 'tank', model: 'SEAGATE ST4000NM0023', serial: 'SERIAL123' },
	// A model the drive database does not know (#564): no wattage at all, so its DRAW
	// track is placed entirely from the database's typical drive.
	{ device: '/dev/sdh', label: 'spare-2', pool: null, model: 'FAKEDRIVE FD8000NA' },
];
// spare-1 left at TrueNAS' Always On default raises standby_disabled (#226).
// EPC as the probe reports it (#20): tank-1 mirrors its 30 min into Standby Z,
// tank-2 is the #226 drive that keeps it outside EPC, the WDs expose no EPC,
// and spare-1 has not been read yet.
const off = { enabled: false, ms: 0 };
const epc: Record<string, object> = {
	'tank-1': {
		supported: true,
		idle_a: { enabled: true, ms: 2000 },
		idle_b: { enabled: true, ms: 600_000 },
		standby_z: { enabled: true, ms: 1_800_000 },
	},
	'tank-2': { supported: true, idle_a: off, idle_b: off, idle_c: off, standby_y: off, standby_z: off },
	'backup-1': { supported: false },
};
for (const d of disks) {
	registerDisk(db, {
		...d,
		serial: d.serial ?? d.label,
		hdd_standby: d.label === 'spare-1' ? 'ALWAYS ON' : '30',
		adv_power_mgmt: d.label === 'spare-1' ? 'DISABLED' : '1',
		epc: epc[d.label] ? JSON.stringify(epc[d.label]) : undefined,
	});
}

// UNREADABLE (#204): the device would not answer, so the probe recorded that
// rather than guessing ACTIVE. Must render as its own band — neither spinning
// nor spun-down, and distinct from the NO DATA hatch.
const unreadableFrom = now - 9 * H;
for (let t = unreadableFrom; t < unreadableFrom + 4 * H; t += 30 * 60) {
	insertState(db, '/dev/sdb', 'UNREADABLE', 'unreadable', t);
}

// One faulted member exercises the #209 surfaces. tank-2 stays ONLINE beside it:
// a degraded pool must not paint every member as broken, or the one that
// actually failed stops standing out.
db.prepare(
	"UPDATE disks SET vdev_state = 'FAULTED', vdev_note = 'too many errors', vdev_read = 86, vdev_cksum = 23 WHERE label = 'tank-3'",
).run();
db.prepare("UPDATE disks SET vdev_state = 'ONLINE' WHERE label IN ('tank-1', 'tank-2', 'tank-5', 'backup-1')").run();
db.prepare("UPDATE disks SET vdev_state = 'REMOVED' WHERE label = 'tank-4'").run();
db.prepare(`
  INSERT INTO config (key, value, updated_at) VALUES ('pool_health', ?, unixepoch())
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
`).run(JSON.stringify({ tank: 'DEGRADED', backup: 'ONLINE' }));
const hdd = (device: string) => ({
	device,
	state: 'ONLINE',
	read: 0,
	write: 0,
	cksum: 0,
	class: 'data',
	group: '',
	rotational: true,
});
const ssd = (device: string) => ({ ...hdd(device), rotational: false });
db.prepare(`
  INSERT INTO config (key, value, updated_at) VALUES ('pool_status', ?, unixepoch())
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
`).run(
	JSON.stringify({
		tank: {
			health: 'DEGRADED',
			status_text:
				'One or more devices are faulted in response to persistent errors. Sufficient replicas exist for the pool to continue functioning in a degraded state.',
			errors_text: 'No known data errors',
			// Roles and vdevs (#310); the NVMe leaves are SSDs, named but never monitored.
			vdevs: [
				{ ...hdd('/dev/sda1'), group: 'raidz2-0' },
				{ ...hdd('/dev/sdb1'), group: 'raidz2-0' },
				{ ...hdd('/dev/sdc1'), group: 'raidz2-0', state: 'FAULTED', read: 86, cksum: 23, note: 'too many errors' },
				{ ...hdd('/dev/sdg1'), group: 'raidz2-0' },
				// tank-4 was pulled, so zpool names its leaf by a partuuid that no longer resolves.
				{ ...hdd('/dev/disk/by-partuuid/demo-0000'), group: 'raidz2-0', state: 'REMOVED', rotational: undefined },
				{ ...ssd('/dev/nvme0n1p1'), class: 'cache' },
				{ ...ssd('/dev/nvme1n1p1'), class: 'special', group: 'mirror-1' },
				{ ...ssd('/dev/nvme2n1p1'), class: 'special', group: 'mirror-1' },
			],
		},
		backup: { health: 'ONLINE', status_text: '', errors_text: 'No known data errors', vdevs: [hdd('/dev/sdd1')] },
		// All flash, so it registers no drive: Settings lists it as never monitored (#143).
		'boot-pool': { health: 'ONLINE', status_text: '', errors_text: 'No known data errors', vdevs: [] },
		// An SSD pool: where System changes (#426) suggests saving the spin-down script.
		fast: { health: 'ONLINE', status_text: '', errors_text: 'No known data errors', vdevs: [] },
	}),
);

// Scheduled runs (#236) start a little after a minute boundary their task's cron
// names; the registry below is built from these instants, in UTC.
const minuteOf = (t: number) => Math.floor(t / 60) * 60;
const SCRUB_FIRED = minuteOf(now - 3 * H);
const CLOUDSYNC_FIRED = minuteOf(now - 12 * H);
const BACKUP_FIRED = minuteOf(now - 7 * H);
// An hourly snapshot task: two of its runs below woke tank (#180).
const SNAPSHOT_FIRED = minuteOf(now - 18 * H);
const SMART_FIRED = minuteOf(now - 10.8 * H);
// The same cloud sync, run by hand from the UI at no scheduled minute (#237).
const CLOUDSYNC_BY_HAND = minuteOf(now - 2 * H) + 17;

// What #210 exists for: hours of spinning with no process behind it. The scrub
// is left running, the case that most needs to be visible.
db.prepare('INSERT INTO maintenance_spans (pool, kind, started_at, ended_at, last_seen_at) VALUES (?, ?, ?, ?, ?)').run(
	'tank',
	'resilver',
	now - 20 * H,
	now - 14 * H,
	now - 14 * H,
);
db.prepare(
	'INSERT INTO maintenance_spans (pool, kind, started_at, ended_at, last_seen_at) VALUES (?, ?, ?, NULL, ?)',
).run('tank', 'scrub', SCRUB_FIRED + 40, now);

// registerDisk stamps joined_at = now; backdate memberships to before the window
// so the 24h state history isn't clamped out as pre-membership 'nodata'.
db.prepare('UPDATE pool_memberships SET joined_at = ? WHERE left_at IS NULL').run(now - 25 * H);
db.prepare('UPDATE disks SET hdd_standby_changed_at = NULL').run();

const st = (device: string, tier: 'spinning' | 'low_power' | 'sleep', raw: string, hoursAgo: number) =>
	insertState(db, device, raw, tier, now - Math.round(hoursAgo * H));

insertState(db, '/dev/sdg', 'UNSUPPORTED', 'unsupported', now - 24 * H);

// spare-2: wakes a few times a day for a short job, then sleeps on its timer.
st('/dev/sdh', 'spinning', 'ACTIVE', 24);
st('/dev/sdh', 'sleep', 'STANDBY', 22);
st('/dev/sdh', 'spinning', 'ACTIVE', 16);
st('/dev/sdh', 'sleep', 'STANDBY', 15);
st('/dev/sdh', 'spinning', 'ACTIVE', 9);
st('/dev/sdh', 'sleep', 'STANDBY', 8.4);
st('/dev/sdh', 'spinning', 'ACTIVE', 1.5);
st('/dev/sdh', 'sleep', 'STANDBY', 0.9);

// backup-1: sleeps most of the day.
st('/dev/sdd', 'spinning', 'IDLE', 24);
st('/dev/sdd', 'sleep', 'STANDBY', 20);
insertState(db, '/dev/sdd', 'IDLE', 'spinning', BACKUP_FIRED + 25);
st('/dev/sdd', 'sleep', 'STANDBY', 5);
st('/dev/sdd', 'spinning', 'IDLE', 3);
st('/dev/sdd', 'sleep', 'STANDBY', 2);

// Before/after (#428): two weeks of backup-1 around two changes. Up to 7 days ago it
// woke ~12 times a day to temperature reads; after the operator's marker, ~3 times
// for its nightly backup. HDD Standby changed 10 days ago, which caps the operator
// marker's "before" at 3 days, and power polling stopped for ~10h eight days ago,
// a gap the comparison must exclude rather than count as awake.
const DAY = 24 * H;
const diskIdOf = (device: string) => getDiskIdByDevice(db, device)!;
const WORKAROUND_AT = now - 7 * DAY;
db.prepare("UPDATE pool_memberships SET joined_at = ? WHERE pool = 'backup'").run(now - 15 * DAY);
db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(now - 14 * DAY, now - 8.6 * DAY);
db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(now - 8.2 * DAY, now - 25 * H);
const backupWake = (at: number, process: string) =>
	insertWake(db, {
		device: '/dev/sdd',
		pool: 'backup',
		woken_at: at,
		attributions: [
			{
				process_name: process,
				pool: 'backup',
				read_count: 4,
				write_count: 0,
				first_event_at: at - 3,
				last_event_at: at - 1,
				confidence: 'high',
				is_primary: true,
			},
		],
	});
for (let t = minuteOf(now - 14 * DAY); t < now - 25 * H; t += 2 * H) {
	const before = t < WORKAROUND_AT;
	const slot = Math.round((t - (now - 14 * DAY)) / (2 * H));
	if (!before && slot % 4 !== 0) continue;
	const at = t + (slot % 5) * 7 * 60;
	insertState(db, '/dev/sdd', 'IDLE', 'spinning', at);
	insertState(db, '/dev/sdd', 'STANDBY', 'sleep', at + (before ? 85 : 35) * 60);
	backupWake(at, before ? (slot % 3 === 0 ? 'smartctl' : 'middlewared') : slot % 12 === 0 ? 'restic' : 'smbd');
}
recordMarker(db, {
	at: now - 10 * DAY,
	kind: 'hdd_standby_changed',
	source: 'detected',
	scope: { type: 'drive', disk_id: diskIdOf('/dev/sdd'), pool: 'backup' },
	label: standbyMarkerLabel('10', '30'),
});
recordMarker(db, {
	at: WORKAROUND_AT,
	kind: 'operator',
	source: 'operator',
	scope: { type: 'pool', pool: 'backup' },
	label: 'Stopped drive temperature polling',
});
// Six hours old: a short comparison, and a marker line inside the timeline's 24h view.
recordMarker(db, {
	at: minuteOf(now - 6 * H),
	kind: 'operator',
	source: 'operator',
	scope: { type: 'pool', pool: 'tank' },
	label: 'Moved an app dataset onto tank',
});
// spare-1: no pool, so no activity or wake attribution can exist for it — but its
// power history is recorded like any other drive, which is the whole reason the
// Unknown bucket renders instead of dropping the disk.
st('/dev/sde', 'spinning', 'IDLE_B', 24);
st('/dev/sde', 'sleep', 'STANDBY_Z', 21);
st('/dev/sde', 'spinning', 'IDLE_B', 9);
st('/dev/sde', 'sleep', 'STANDBY_Z', 7.5);

// An attribution carrying these resolves to an attribution_identities row (#78),
// which is what lets the Events table and Wake Causes card open the detail panel
// (#171). Without them both surfaces render, but every waker is an inert label.
const wakerIdentity = (over: Partial<IdentityFields>): IdentityFields => ({
	rawProcess: '',
	commandLine: '',
	parentProcess: 'init',
	containerId: '',
	containerName: '',
	containerImage: '',
	composeProject: '',
	composeService: '',
	cgroupPath: '',
	runtime: '',
	userId: 0,
	process: '',
	samplePath: '/mnt/tank',
	knownCause: null,
	kbFingerprint: signatureFingerprint,
	...over,
});

// Unrecognised on purpose: the demo needs one waker the knowledge base cannot
// name, since "what is this thing" is the case the panel's raw facts exist for.
//
// The container name is the one a TrueNAS app really reports: compose names
// every container `ix-<app_instance>-<service>-<n>`, which is why the UI renders
// the compose identity instead of that string (#172).
const NEXTCLOUD_CONTAINER = 'ix-nextcloud-nextcloud-1';

// TrueNAS's Nextcloud app runs the Apache image, so its file access is apache2, not php-fpm.
const NEXTCLOUD_IDENTITY = wakerIdentity({
	rawProcess: 'apache2',
	process: 'apache2',
	commandLine: 'apache2 -DFOREGROUND',
	parentProcess: 'apache2',
	containerId: 'c_nextcloud',
	containerName: NEXTCLOUD_CONTAINER,
	containerImage: 'nextcloud:34.0.2',
	composeProject: 'ix-nextcloud',
	composeService: 'nextcloud',
	runtime: 'docker',
	userId: 33,
	samplePath: '/mnt/tank/nextcloud/data/appdata/preview',
});

// Recognised, so the panel's label/expected/advice block has something to show.
// The command line matches the one the re-match trail below was seeded against,
// so this is one identity carrying wakes, sessions *and* a provenance history
// rather than three lookalikes — which is what a real deployment produces.
const SMBD_IDENTITY = wakerIdentity({
	rawProcess: 'smbd',
	process: 'smbd',
	commandLine: '/usr/sbin/smbd --foreground',
	cgroupPath: '/system.slice/smbd.service',
	samplePath: '/mnt/tank/shared/projects',
	knownCause: 'samba-smbd',
});

// Unrecognised but running under a unit (#176) — the case the panel's `unit`
// field exists for: the only lead on a stranger in middlewared's tree.
const UNKNOWN_TOOL_IDENTITY = wakerIdentity({
	rawProcess: 'ffmpeg',
	process: 'ffmpeg',
	commandLine: '',
	parentProcess: 'init',
	cgroupPath: '/system.slice/middlewared.service',
	samplePath: '/mnt/tank/shared/projects',
	knownCause: null,
});

// The opposite end: a kernel thread in the root cgroup, canonicalised to ''.
const NFSD_IDENTITY = wakerIdentity({
	rawProcess: 'nfsd',
	process: 'nfsd',
	commandLine: '',
	parentProcess: '',
	cgroupPath: '',
	samplePath: '/mnt/tank/shared/archive',
	knownCause: 'nfsd',
});

// tank parks member by member and spins up as a pool; each wake is recorded at
// that spin-up, on the members whose transition was observable, with one cause.
type Attribution = NonNullable<Parameters<typeof insertWake>[1]['attributions']>[number];
const fileCause = (process_name: string, identity: IdentityFields, at: number, dataset: string | null = null) =>
	({
		process_name,
		container_id: identity.containerId || null,
		container_name: identity.containerName || null,
		pool: 'tank',
		dataset,
		read_count: 2,
		write_count: 3,
		first_event_at: at - 4,
		last_event_at: at - 1,
		confidence: 'high',
		source: 'file',
		is_primary: true,
		identity,
	}) satisfies Attribution;
const sourceCause = (
	source: 'txg' | 'journal' | 'zfs',
	process_name: string,
	at: number,
	detail: string | null,
	confidence: 'high' | 'medium' = 'high',
) =>
	({
		process_name,
		pool: 'tank',
		read_count: 0,
		write_count: 0,
		first_event_at: at - 2,
		last_event_at: source === 'zfs' ? at + H : at - 2,
		confidence,
		source,
		detail,
		is_primary: true,
	}) satisfies Attribution;
// An eBPF wake: smbd verified writing in the TXG whose flush woke tank, built by the
// real capture join so the demo stores what the poll loop would.
const verifiedSambaWrite = (at: number): Attribution[] => {
	const ms = (s: number) => (at + s) * 1000;
	return buildCaptureAttribution(
		{
			rows: [
				{ kind: 'txg_sync', pool: 'tank', txg: 48455, first_ms: ms(-3), last_ms: ms(-3), mono_us: 5_000_000 },
				{
					kind: 'txg_writer',
					pool: 'tank',
					dataset: 'tank/shared',
					txg: 48455,
					verified: true,
					count: 3,
					first_ms: ms(-6),
					last_ms: ms(-5),
					proc: {
						pid: 4120,
						start: '7731',
						comm: 'smbd',
						cmdline: '/usr/sbin/smbd --foreground',
						cgroup_path: '/system.slice/smbd.service',
					},
				},
			],
			next_seq: 1,
			dropped: 0,
			from_ms: ms(-30),
			through_ms: ms(0),
			gaps: [],
		},
		'tank',
		{ from: ms(-20), to: ms(0) },
		{
			pool: 'tank',
			written: [{ pool: 'tank', txg: 48455, nwritten: 196_608, ndirty: 131_072, at: new Date(ms(2)).toISOString() }],
			idle: [],
		},
		true,
		false,
	).attrs;
};
// The same write with enhanced tracing off: smbd and rsync wrote to tank before its flush, so both are likely writers.
const likelySambaWrite = (at: number): Attribution[] => {
	const ms = (s: number) => (at + s) * 1000;
	const write = (comm: string, pid: number, cmdline: string, dataset: string, s: number) =>
		({
			kind: 'activity',
			op: 'write',
			pool: 'tank',
			dataset,
			count: 4,
			first_ms: ms(s),
			last_ms: ms(s + 1),
			proc: { pid, start: '7731', comm, cmdline, cgroup_path: `/system.slice/${comm}.service` },
		}) as const;
	return buildCaptureAttribution(
		{
			rows: [
				{ kind: 'txg_sync', pool: 'tank', txg: 48710, first_ms: ms(-3), last_ms: ms(-3), mono_us: 5_000_000 },
				write('smbd', 4120, '/usr/sbin/smbd --foreground', 'tank/shared', -6),
				write('rsync', 5230, 'rsync -a /mnt/tank/shared/ /mnt/tank/archive/', 'tank/archive', -7),
			],
			next_seq: 1,
			dropped: 0,
			from_ms: ms(-30),
			through_ms: ms(0),
			gaps: [{ from_ms: ms(-30), to_ms: ms(0), stream: 'txg_writers', reason: 'inactive' }],
		},
		'tank',
		{ from: ms(-20), to: ms(0) },
		{
			pool: 'tank',
			written: [
				{
					pool: 'tank',
					txg: 48710,
					nwritten: 98_304,
					ndirty: 65_536,
					birth_ms: ms(-8),
					at: new Date(ms(2)).toISOString(),
				},
			],
			idle: [],
		},
		true,
		false,
	).attrs;
};
const RCLONE_IDENTITY: IdentityFields = {
	rawProcess: 'rclone',
	commandLine: 'rclone sync /mnt/tank/shared remote:shared',
	parentProcess: 'middlewared',
	containerId: '',
	containerName: '',
	containerImage: '',
	composeProject: '',
	composeService: '',
	cgroupPath: '/system.slice/middlewared.service',
	runtime: '',
	userId: 0,
	process: 'rclone',
	samplePath: '/mnt/tank/shared',
	knownCause: null,
	kbFingerprint: signatureFingerprint,
};

// Hours ago. tank-4 leaves at 8h; tank-2 is UNREADABLE from 9h to 5h, so neither
// appears in a wake it could not have been seen to take part in.
const hoursAgo = (h: number) => now - Math.round(h * H);
const WAKE_PHP_1 = hoursAgo(7);
const WAKE_PHP_2 = hoursAgo(4.2);
const WAKE_SMBD = hoursAgo(9);
const WAKE_SMART_TEST = hoursAgo(10.8);
// `also` rows go through the real selectPrimary, so the demo shows its flush and tie marks.
const cycles: {
	sleep: number;
	wake: number;
	cause: (at: number) => Attribution;
	also?: (at: number) => Attribution[];
	capture?: (at: number) => Attribution[];
	smb?: boolean;
}[] = [
	{ sleep: 23.5, wake: 21.5, cause: at => sourceCause('txg', 'ZFS txg sync', at, 'txg 48190 · 12 KiB flushed') },
	{ sleep: 21, wake: 20, cause: at => sourceCause('zfs', 'ZFS resilver', at, null) },
	{
		sleep: 19.5,
		wake: (now - SNAPSHOT_FIRED - 30) / H,
		cause: at => ({
			...sourceCause('zfs', 'ZFS snapshot', at, '1 snapshot of tank/shared · @auto-hourly'),
			dataset: 'tank/shared',
			last_event_at: at - 1,
		}),
	},
	{
		sleep: 16.8,
		wake: (now - SNAPSHOT_FIRED - 2 * H - 30) / H,
		// 25.x middlewared logs as asyncio_loop; the KB names it from its unit (#180).
		cause: at => ({
			...sourceCause(
				'journal',
				'middlewared',
				at,
				'middlewared.service · pam_unix(middleware-unix:session): session opened for user root',
				'medium',
			),
			raw_process_name: 'asyncio_loop',
			enrichment_source: 'knowledge',
		}),
	},
	{ sleep: 13.8, wake: 13.2, cause: at => fileCause(UNKNOWN_TOOL_IDENTITY.process, UNKNOWN_TOOL_IDENTITY, at) },
	{
		sleep: 12.9,
		wake: (now - CLOUDSYNC_FIRED - 30) / H,
		cause: at => fileCause('rclone', RCLONE_IDENTITY, at, 'tank/shared'),
	},
	{
		sleep: 11.6,
		wake: (now - SMART_FIRED - 30) / H,
		cause: at => ({
			...sourceCause('journal', SMART_TEST_PROCESS, at, 'SMART short test · middlewared.service', 'medium'),
			raw_process_name: 'disk.smart_test SHORT',
		}),
	},
	{
		sleep: 10.6,
		wake: 10,
		cause: at => fileCause(NFSD_IDENTITY.process, NFSD_IDENTITY, at, 'tank/shared'),
		also: at => [sourceCause('txg', 'ZFS txg sync', at, 'txg 48302 · 2.1 MiB flushed')],
	},
	{ sleep: 9.8, wake: 9, cause: at => fileCause('smbd', SMBD_IDENTITY, at, 'tank/shared'), smb: true },
	{ sleep: 8.5, wake: 7, cause: at => fileCause('apache2', NEXTCLOUD_IDENTITY, at, 'tank/nextcloud') },
	{
		sleep: 6.7,
		wake: 6.1,
		cause: at => sourceCause('txg', 'ZFS txg sync', at, 'txg 48377 · 36 KiB flushed (3 syncs)'),
		also: at => [sourceCause('journal', 'cron', at, 'cron.service · (root) CMD (/usr/local/bin/backup.sh)', 'medium')],
	},
	{ sleep: 5, wake: 4.2, cause: at => fileCause('apache2', NEXTCLOUD_IDENTITY, at, 'tank/nextcloud') },
	{
		sleep: 3.9,
		wake: (now - SCRUB_FIRED - 40) / H,
		cause: at => sourceCause('zfs', 'ZFS scrub', at, null),
	},
	{ sleep: 2.6, wake: 2.2, cause: at => fileCause('smbd', SMBD_IDENTITY, at), capture: likelySambaWrite, smb: true },
	{ sleep: 1.6, wake: 1.1, cause: at => fileCause('smbd', SMBD_IDENTITY, at), capture: verifiedSambaWrite, smb: true },
];

// How long before the pool parks each member does: tank-3 is always last.
const parkLead: Record<string, number> = { '/dev/sda': 0.12, '/dev/sdb': 0.05, '/dev/sdc': 0, '/dev/sdf': 0.08 };
const present = (device: string, h: number) =>
	(device !== '/dev/sdf' || h > 8) && (device !== '/dev/sdb' || h <= 5 || h > 9);
for (const device of Object.keys(parkLead)) st(device, 'spinning', 'IDLE_B', 24);
for (const [i, c] of cycles.entries()) {
	const at = Math.round(now - c.wake * H);
	for (const d of Object.keys(parkLead).filter(d => present(d, c.sleep))) {
		const parkAt = c.sleep + parkLead[d]!;
		// PowerChoice steps down through reduced-RPM idle before parking the motor
		// (the low_power tier), on tank-2 once.
		if (d === '/dev/sdb' && i === 1) st(d, 'low_power', 'IDLE_C', parkAt + 0.3);
		st(d, 'sleep', 'STANDBY_Z', parkAt);
	}
	const woken = Object.keys(parkLead).filter(d => present(d, c.sleep) && present(d, c.wake));
	for (const d of woken) insertState(db, d, d === '/dev/sdf' ? 'ACTIVE' : 'IDLE_B', 'spinning', at);
	const { wakeEventId } = insertWake(db, {
		pool: 'tank',
		woken_at: at,
		disks: woken.map(device => ({ device })),
		attributions: c.capture
			? c.capture(at)
			: c.also
				? selectPrimary([c.cause(at), ...c.also(at)], { wakeAt: new Date(at * 1000) })
				: [c.cause(at)],
		...(c.capture && { attributionStatus: 'confirmed' as const }),
	});
	// The smbd wakes carry the clients Samba held at detection (#239).
	if (c.smb) {
		insertWakeSmbSample(db, wakeEventId, {
			sampledAt: at,
			sessions: [
				{ session_id: '3819052890', username: 'alice', machine: 'laptop1', addresses: ['ipv4:192.0.2.50:49702'] },
				{ session_id: '1174405120', username: 'backup', machine: '192.0.2.12', addresses: ['ipv4:192.0.2.12:50311'] },
			],
		});
	}
}
// tank-4 (#286) parks before it leaves: the demo's probe is unreachable, so absence
// is never judged here, and an ACTIVE tail would hold the pool awake to now.
db.prepare('UPDATE disks SET last_seen_at = ? WHERE serial = ?').run(hoursAgo(8), 'tank-4');

// Platter I/O (#402) from each drive's power history, noise keyed on minutes before now so
// every run draws the same: spare-1 idle while spinning, backup-1 busy unattributed and idle
// awake for hours before parking (#409 flags it), a probe-restart gap, tank-4 pulled.
{
	const B = PLATTER_BUCKET_SECONDS;
	const gapFrom = minuteOf(hoursAgo(15.5));
	const gapTo = minuteOf(hoursAgo(15.2));
	const noise = (seed: number) => {
		const x = Math.sin(seed * 12.9898) * 43758.5453;
		return x - Math.floor(x);
	};
	const tankWakes = (
		db.prepare("SELECT woken_at FROM wake_events WHERE pool = 'tank'").all() as { woken_at: number }[]
	).map(w => w.woken_at);
	const members = db.prepare('SELECT disk_id, device FROM pool_memberships WHERE left_at IS NULL').all() as {
		disk_id: number;
		device: string;
	}[];
	const tiersOf = (diskId: number) =>
		db.prepare('SELECT tier, recorded_at FROM disk_states WHERE disk_id = ? ORDER BY recorded_at').all(diskId) as {
			tier: string;
			recorded_at: number;
		}[];
	const tierAt = (tiers: { tier: string; recorded_at: number }[], t: number) =>
		tiers.findLast(s => s.recorded_at <= t)?.tier ?? 'unknown';
	const tank1 = tiersOf(members.find(m => m.device === '/dev/sda')!.disk_id);

	const rows: PlatterIoBucket[] = [];
	for (const { disk_id, device } of members) {
		const tiers = tiersOf(disk_id);
		for (let t = minuteOf(now - 24 * H); t < minuteOf(now) - B; t += B) {
			if (t >= gapFrom && t < gapTo) continue;
			if (device === '/dev/sdf' && t > hoursAgo(8)) continue;
			const n = noise(disk_id * 100_003 + (minuteOf(now) - t) / B);
			let reads = 0;
			let writes = 0;
			// Busy ms in the minute. A scrub or backup saturates a disk; a wake's catch-up
			// and a media stream keep it partly busy; housekeeping writes barely register.
			let busy: number | null = null;
			// tank-2's unreadable stretch: the platter still answers, so it follows its peers.
			const tier = tierAt(tiers, t) === 'unreadable' ? tierAt(tank1, t) : tierAt(tiers, t);
			const awake = tier !== 'sleep' && tier !== 'low_power';
			if (device === '/dev/sdg') {
				reads = Math.round(n * 40);
				writes = n > 0.6 ? Math.round(n * 30) : 0;
			} else if (awake && device === '/dev/sde') {
				// Spinning with nothing to do: the drive ignoring its timer.
			} else if (awake && device === '/dev/sdh') {
				// Busy for its job's first quarter hour after each wake, then idle until standby.
				const woke = [24, 16, 9, 1.5].map(h => hoursAgo(h)).filter(w => t >= w);
				const since = woke.length ? t - Math.max(...woke) : Infinity;
				if (since < 15 * 60) {
					reads = 200 + Math.round(n * 400);
					busy = 30_000 + Math.round(n * 25_000);
				}
			} else if (awake && device === '/dev/sdd') {
				if (t >= BACKUP_FIRED && t < BACKUP_FIRED + 40 * 60) {
					writes = 800 + Math.round(n * 400);
					busy = 42_000 + Math.round(n * 15_000);
				} else if (t >= hoursAgo(3) && t < hoursAgo(2)) reads = 2 + Math.round(n * 6);
			} else if (awake) {
				const sinceWake = Math.min(...tankWakes.map(w => (t >= w ? t - w : Infinity)));
				if (t >= SCRUB_FIRED + 40) {
					reads = 1500 + Math.round(n * 500);
					busy = 52_000 + Math.round(n * 8_000);
				} else if (sinceWake < 12 * 60) {
					reads = 60 + Math.round(n * 200);
					writes = Math.round(n * 80);
					busy = Math.round((1 - sinceWake / (12 * 60)) * 35_000 + n * 6_000);
				} else if (t >= hoursAgo(6) && t < hoursAgo(4)) {
					// An evening's media stream: steady sequential reads.
					reads = 250 + Math.round(n * 300);
					busy = 14_000 + Math.round(n * 16_000);
				} else if (n > 0.8 || ((minuteOf(now) - t) / B) % 20 === 0) writes = 1 + Math.round(n * 4);
			}
			const reset = device === '/dev/sda' && t === gapTo;
			rows.push({
				bucket_start: t,
				disk_id,
				reset,
				reads,
				writes,
				sectors_read: reads * 256,
				sectors_written: writes * 64,
				io_ticks: Math.min(60_000, busy ?? (reads + writes) * 8),
				sampled_from: t - 2,
				sampled_to: t + B - 2,
			});
		}
	}
	insertPlatterIo(db, rows);
}

// ── Knowledge-base digest (#78) ──────────────────────────────────────────────
// A completed re-match run with a few transitions, so the post-upgrade digest
// card has something to render for screenshots and manual QA. Mirrors what a
// real upgrade produces: previously-unknown identities recognised, one matched
// more specifically, and one program whose guidance was reworded.
const kbIdentity = (
	rawProcess: string,
	commandLine: string,
	cause: string | null,
	displayName?: string,
	// Seeded on the TrueNAS daemons so the demo exercises the unit anchor (#176).
	cgroupPath = '',
) =>
	upsertIdentity(
		db,
		{
			rawProcess,
			commandLine,
			parentProcess: 'init',
			containerId: '',
			containerName: '',
			containerImage: '',
			composeProject: '',
			composeService: '',
			cgroupPath,
			runtime: '',
			userId: 0,
			// The knowledge base renames some identities for display (asyncio_loop →
			// middlewared). upsertIdentity memoises by hash, so whichever seeding
			// step reaches an identity first decides this — state it here rather
			// than depending on the order these blocks happen to run in.
			process: displayName ?? rawProcess,
			samplePath: '/mnt/tank/demo',
			knownCause: cause,
			// The real fingerprint, so the boot re-match treats these as already
			// judged and leaves the seeded digest intact.
			kbFingerprint: signatureFingerprint,
		},
		now - 2 * H,
	);

const kbRunId = Number(
	db
		.prepare(
			`INSERT INTO kb_backfill_runs
         (started_at, finished_at, trigger, from_fingerprint, to_fingerprint,
          identities_evaluated, identities_changed)
       VALUES (?, ?, 'boot', 'demo-previous', ?, 9, 3)`,
		)
		.run(now - 2 * H, now - 2 * H, signatureFingerprint).lastInsertRowid,
);

const kbAudit = db.prepare(
	`INSERT INTO attribution_audit
     (run_id, identity_id, at, kb_fingerprint, old_cause, new_cause, matched_signature, candidates, rows_affected)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
);

kbAudit.run(
	kbRunId,
	kbIdentity(
		'asyncio_loop',
		'/usr/bin/python3 /usr/local/bin/middlewared',
		'truenas-middlewared',
		'middlewared',
		'/system.slice/middlewared.service',
	),
	now - 2 * H,
	signatureFingerprint,
	null,
	'truenas-middlewared',
	'asyncio-loop-argv',
	null,
	834,
);
kbAudit.run(
	kbRunId,
	kbIdentity('smbd', '/usr/sbin/smbd --foreground', 'samba-smbd', undefined, '/system.slice/smbd.service'),
	now - 2 * H,
	signatureFingerprint,
	null,
	'samba-smbd',
	'daemon',
	null,
	413,
);
// A broad match giving way to a specific one. `old_cause` is a retired id: the
// digest only counts old causes, and prose is always rendered from the current
// registry by the *new* id.
kbAudit.run(
	kbRunId,
	kbIdentity(
		'python3',
		'/usr/bin/python3 /usr/local/bin/middlewared --debug',
		'truenas-middlewared',
		undefined,
		'/system.slice/middlewared.service',
	),
	now - 2 * H,
	signatureFingerprint,
	'generic-file-access',
	'truenas-middlewared',
	'cgroup-anchor',
	JSON.stringify([{ id: 'truenas-middlewared', specificity: 2 }]),
	62,
);

// Every program is already known to this install; one of them was reworded
// without any signature moving — the "updated guidance" half of the digest,
// which never triggers a re-match.
const kbContent = db.prepare(
	'INSERT OR REPLACE INTO kb_program_content (program_id, content_hash, created_at, updated_at) VALUES (?, ?, ?, ?)',
);
for (const p of guidance) {
	// A stale hash on one program leaves the real boot-time content sync to
	// detect the rewording itself, rather than faking the result.
	const reworded = p.id === 'samba-smbd';
	kbContent.run(p.id, reworded ? 'demo-stale-hash' : guidanceContentHash(p), now - 40 * H, now - 40 * H);
}

// Present as an install already running this build, so the boot re-match is the
// no-op it would be in production and the seeded digest survives.
setKbState(db, {
	[KB_SIGNATURE_FINGERPRINT]: signatureFingerprint,
	[KB_CONTENT_FINGERPRINT]: contentFingerprint,
});

// Continuous IO sessions (#84) for the timeline's PROCESS track. Some are timed
// to straddle a wake instant above and carry the same identity the wake was
// attributed to (apache2, smbd) — those are the runs that spun the pool up, and
// the track paints them as such. The rest are ordinary activity on a pool that
// was already awake, so the track has both to tell apart.
// Sessions resolve to an attribution identity (#78) so the process track can
// show the captured comm alongside the display name. `rawProcess` defaults to
// the process name — only middlewared actually presents under a different comm.
const sesIdentity = (
	process_name: string,
	container_name: string,
	dataset: string | null,
	identity?: Partial<IdentityFields>,
): IdentityFields => ({
	rawProcess: process_name,
	commandLine: '',
	parentProcess: 'init',
	containerId: container_name ? `c_${container_name}` : '',
	containerName: container_name,
	containerImage: '',
	composeProject: '',
	composeService: '',
	cgroupPath: '',
	runtime: container_name ? 'docker' : '',
	userId: 0,
	process: process_name,
	samplePath: dataset ? `/mnt/${dataset}` : '/mnt/tank',
	knownCause: null,
	kbFingerprint: signatureFingerprint,
	...identity,
});
// container_id comes from the identity, as on a wake attribution: WOKE_DISK_SQL
// joins the two on it.
const ses = (
	process_name: string,
	container_name: string,
	pool: string,
	dataset: string | null,
	started_at: number,
	ended_at: number | null,
	identity?: Partial<IdentityFields>,
): IoSession => {
	const ident = sesIdentity(process_name, container_name, dataset, identity);
	return {
		id: null,
		process_name,
		container_id: ident.containerId,
		container_name,
		pool,
		dataset,
		started_at,
		ended_at: ended_at ?? now,
		read_count: 12,
		write_count: 4,
		sample_count: 6,
		active_seconds: Math.round(((ended_at ?? now) - started_at) * 0.4),
		open: ended_at === null,
		identity: ident,
	};
};

flushIoSessions(db, [
	// Wakers: the attributed identity, running across the instant its wake was
	// recorded at (the access precedes the detected spin-up).
	// The captured facts are repeated from the wake attributions above so both
	// resolve to one identity row: a process that woke a pool and then kept
	// working is one thing, and the detail panel's totals only read correctly
	// (#171) if its sessions and its wakes hang off the same identity.
	ses('apache2', NEXTCLOUD_CONTAINER, 'tank', 'tank/nextcloud', WAKE_PHP_1 - 20, WAKE_PHP_1 + 300, NEXTCLOUD_IDENTITY),
	ses('apache2', NEXTCLOUD_CONTAINER, 'tank', 'tank/nextcloud', WAKE_PHP_2 - 15, WAKE_PHP_2 + 120, NEXTCLOUD_IDENTITY),
	ses('smbd', '', 'tank', 'tank/shared', WAKE_SMBD - 40, WAKE_SMBD + 600, SMBD_IDENTITY),
	// Ordinary activity on an already-awake pool — no wake attributed to these.
	ses('plexmediaserver', 'ix-plex-plex-1', 'tank', 'tank/shared', now - 20 * H, now - 20 * H + 2400, {
		containerImage: 'plexinc/pms-docker:1.43.3.10828-00f62d37d',
		composeProject: 'ix-plex',
		composeService: 'plex',
	}),
	// A sidecar: the process name says "postgres" and nothing else, so the app
	// it belongs to is the only thing that makes the row legible.
	ses('postgres', 'ix-immich-pgvecto-1', 'tank', 'tank/db', WAKE_SMART_TEST + 120, WAKE_SMART_TEST + 600, {
		containerImage: 'ghcr.io/immich-app/postgres:18-vectorchord0.5.3',
		composeProject: 'ix-immich',
		composeService: 'pgvecto',
	}),
	ses('restic', 'backup', 'backup', 'backup/snapshots', BACKUP_FIRED + 20, BACKUP_FIRED + 5400),
	// A scheduled cloud sync that spun the pool up: violet bar, orange rim.
	ses('rclone', '', 'tank', 'tank/shared', CLOUDSYNC_FIRED + 20, CLOUDSYNC_FIRED + 2400, RCLONE_IDENTITY),
	ses('rclone', '', 'tank', 'tank/shared', CLOUDSYNC_BY_HAND + 3, CLOUDSYNC_BY_HAND + 900),
	// A container started outside compose: name and image resolve, compose
	// identity does not, and the UI falls back to the container name.
	ses('syncthing', 'syncthing', 'tank', 'tank/sync', now - 900, null, {
		containerImage: 'syncthing/syncthing:2.1.2',
	}), // live
	// A run of middlewared polls, seeded under its real comm so the process
	// tooltip shows "middlewared (asyncio_loop)" (#78). Tightly spaced so they
	// merge into a cluster bar at 24h zoom — the shape the original report showed.
	...Array.from({ length: 8 }, (_, i) =>
		ses(
			'middlewared',
			'',
			'tank',
			'tank/demo',
			now - Math.round((6 - i * 0.12) * H),
			now - Math.round((6 - i * 0.12) * H) + 120,
			{
				rawProcess: 'asyncio_loop',
				commandLine: '/usr/bin/python3 /usr/local/bin/middlewared',
				cgroupPath: '/system.slice/middlewared.service',
				knownCause: 'truenas-middlewared',
			},
		),
	),
]);

// backup-1 (single member): the scheduled restic run woke it; the later wake
// recorded nothing, the "No attributions recorded" state of the Events table.
insertWake(db, {
	device: '/dev/sdd',
	pool: 'backup',
	woken_at: BACKUP_FIRED + 25,
	attributions: [
		{
			...fileCause(
				'restic',
				sesIdentity('restic', 'backup', 'backup/snapshots'),
				BACKUP_FIRED + 25,
				'backup/snapshots',
			),
			pool: 'backup',
		},
	],
});
insertWake(db, { device: '/dev/sdd', pool: 'backup', woken_at: now - 3 * H, attributions: [] });

const utcCron = (t: number, dow = '*') => {
	const d = new Date(t * 1000);
	const two = (n: number) => String(n).padStart(2, '0');
	return { minute: two(d.getUTCMinutes()), hour: two(d.getUTCHours()), dom: '*', month: '*', dow };
};
reconcileScheduledTasks(
	db,
	readRegistry({
		timezone: 'UTC',
		covered: ['scrub', 'cloudsync', 'cloud_backup', 'snapshot', 'cron'],
		tasks: [
			{
				kind: 'scrub',
				id: 1,
				name: '',
				datasets: ['tank'],
				threshold_days: 35,
				schedule: utcCron(SCRUB_FIRED, String(new Date(SCRUB_FIRED * 1000).getUTCDay())),
			},
			{
				kind: 'cloudsync',
				id: 2,
				name: 'Offsite nightly',
				datasets: ['tank/shared'],
				schedule: utcCron(CLOUDSYNC_FIRED),
			},
			{
				kind: 'cloud_backup',
				id: 3,
				name: 'Nightly B2 backup',
				datasets: ['backup/snapshots'],
				schedule: utcCron(BACKUP_FIRED),
			},
			{
				kind: 'snapshot',
				id: 4,
				name: 'tank/shared - auto-hourly',
				datasets: ['tank/shared'],
				schedule: { ...utcCron(SNAPSHOT_FIRED), hour: '*' },
			},
			{
				kind: 'cron',
				id: 5,
				name: 'S.M.A.R.T. Test: Daily',
				command: 'midclt call disk.smart_test SHORT \'["*"]\'',
				schedule: utcCron(SMART_FIRED),
			},
		],
	})!,
	now - 25 * H,
);

const iso = (t: number) => new Date(t * 1000).toISOString();
upsertJobs(
	db,
	readJobs({
		jobs: [
			{
				id: 41,
				method: 'pool.scrub.scrub',
				kind: 'scrub',
				pool: 'tank',
				description: "Scrub of pool 'tank'",
				state: 'RUNNING',
				started_at: iso(SCRUB_FIRED + 1),
				initiator: null,
			},
			{
				id: 42,
				method: 'cloud_backup.sync',
				kind: 'cloud_backup',
				task_id: 3,
				state: 'SUCCESS',
				started_at: iso(BACKUP_FIRED + 2),
				finished_at: iso(BACKUP_FIRED + 5400),
				initiator: null,
			},
			{
				id: 43,
				method: 'cloudsync.sync',
				kind: 'cloudsync',
				task_id: 2,
				state: 'SUCCESS',
				started_at: iso(CLOUDSYNC_FIRED + 1),
				finished_at: iso(CLOUDSYNC_FIRED + 2400),
				initiator: null,
			},
			{
				id: 44,
				method: 'cloudsync.sync',
				kind: 'cloudsync',
				task_id: 2,
				state: 'SUCCESS',
				started_at: iso(CLOUDSYNC_BY_HAND),
				finished_at: iso(CLOUDSYNC_BY_HAND + 900),
				initiator: { type: 'LOGIN_PASSWORD' },
			},
		],
	}),
);

// atime (#77): on for tank/shared and inherited by tank/shared/scans; the smbd wake there was all reads.
db.prepare(
	"UPDATE wake_attributions SET read_count = 48, write_count = 0 WHERE process_name = 'smbd' AND dataset = 'tank/shared' AND source = 'file'",
).run();
upsertConfig(db, {
	dataset_atime: JSON.stringify([
		{ dataset: 'tank', atime: 'off', atime_source: 'local', relatime: 'on', relatime_source: 'default' },
		{
			dataset: 'tank/nextcloud',
			atime: 'off',
			atime_source: 'inherited',
			atime_inherited_from: 'tank',
			relatime: 'on',
			relatime_source: 'default',
		},
		{ dataset: 'tank/shared', atime: 'on', atime_source: 'local', relatime: 'off', relatime_source: 'local' },
		{
			dataset: 'tank/shared/scans',
			atime: 'on',
			atime_source: 'inherited',
			atime_inherited_from: 'tank/shared',
			relatime: 'off',
			relatime_source: 'inherited',
			relatime_inherited_from: 'tank/shared',
		},
	]),
});

// The release the System changes card gates on (#426). backup-1, an HGST, already
// spins with no platter I/O past its timer above, which is what offers the remedy.
upsertConfig(db, { truenas_version: '25.10.7' });
// What the poll loop records (#427): the driver still loaded and no tagged entry, so not applied yet.
recordRemedyStatuses(db, { drivetempLoaded: true, initScripts: [], cronJobs: [] }, now, 30 + 60);

// Backdate probe contact so the probe_unreachable rule trips, then run the
// engine so the alert is raised the same way production would raise it (the
// demo DB genuinely has no probe, so the alert is even honest).
upsertConfig(db, { probe_last_contact: String(now - 45 * 60) });
const res = runAlertRules(db);

// One imperative alert (the topology-change path in the poll loop).
raiseAlert(db, {
	key: 'topology_change:backup',
	rule: 'topology_change',
	severity: 'critical',
	title: 'Pool monitoring stopped: backup',
	detail: 'A drive changed identity under a live device path. Restart SpinWatch after resolving the hardware change.',
	context: { pool: 'backup', device: '/dev/sdd' },
});

// Auth is mandatory and a TrueNAS key is required (#243), so a demo DB without
// both lands every screenshot and every `task server:dev` on the setup wizard.
const DEMO_LOGIN = { username: 'admin', password: 'spinwatch' };
await createAdminAccount(db, DEMO_LOGIN.username, DEMO_LOGIN.password);
savePlatformCredential(db, { host: 'mynas.example', username: 'spinwatch', apiKey: '1-demokey' });
// The probe's own verdict, which the poll loop normally stamps. Relative to now,
// never a fixed date: a hardcoded expiry eventually puts the #243 warning banner
// on every page of every screenshot taken from this database.
upsertConfig(db, {
	probe_platform: JSON.stringify({
		state: 'connected',
		key_configured: true,
		auth_mechanism: 'plain',
		capabilities: ['api_key.query', 'app.query', 'auth.me', 'core.get_jobs', 'disk.query'],
		privilege: { roles: ['API_KEY_READ', 'APPS_READ', 'DISK_READ'], full_admin: false },
		key: { expires_at: new Date((now + 90 * 24 * 60 * 60) * 1000).toISOString(), revoked: false },
	}),
});

const active = db.prepare('SELECT COUNT(*) AS n FROM alerts WHERE cleared_at IS NULL').get() as { n: number };
console.log(
	`seeded ${path}: ${disks.length} drives, alerts active=${active.n} (rule pass raised=${res.raised}); ` +
		`sign in as ${DEMO_LOGIN.username} / ${DEMO_LOGIN.password}`,
);
