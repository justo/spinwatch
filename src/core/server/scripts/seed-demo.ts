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
import { openDb, registerDisk, insertState, insertWake, raiseAlert, flushIoSessions } from '../src/db/index';
import type { IoSession } from '../src/db/index';
import type { IdentityFields } from '../src/db/identities';
import { upsertConfig } from '../src/db/queries/config';
import { createAdminAccount } from '../src/db/queries/adminAccount';
import { savePlatformCredential } from '../src/db/queries/platformCredential';
import { readRegistry, reconcileScheduledTasks } from '../src/db/queries/scheduledTasks';
import { readJobs, upsertJobs } from '../src/db/queries/middlewareJobs';
import { setKbState, KB_SIGNATURE_FINGERPRINT, KB_CONTENT_FINGERPRINT } from '../src/db/queries/kbState';
import { runAlertRules } from '../src/poller/alerts/engine';
import { upsertIdentity } from '../src/db/identities';
import {
	signatureFingerprint,
	contentFingerprint,
	programs,
	programContentHash,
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

// `pool: null` is the "Unknown" bucket — a monitored drive with no pool, in
// practice a DEVICES allowlist entry that did not resolve (#189).
const disks: { device: string; label: string; pool: string | null; model: string }[] = [
	{ device: '/dev/sda', label: 'tank-1', pool: 'tank', model: 'ST16000NM001G' },
	{ device: '/dev/sdb', label: 'tank-2', pool: 'tank', model: 'ST16000NM001G' },
	{ device: '/dev/sdc', label: 'tank-3', pool: 'tank', model: 'ST16000NM001G' },
	{ device: '/dev/sdd', label: 'backup-1', pool: 'backup', model: 'WDC WD80EFAX' },
	{ device: '/dev/sde', label: 'spare-1', pool: null, model: 'WDC WD80EFAX' },
	// Pulled mid-window (#286). Its membership stays open — nothing closes one on
	// departure — so every surface still lists it, and `present` is the only
	// thing that stops it being drawn as whatever state it was last seen in.
	{ device: '/dev/sdf', label: 'tank-4', pool: 'tank', model: 'ST16000NM001G' },
];
for (const d of disks) registerDisk(db, { ...d, serial: d.label });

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
db.prepare("UPDATE disks SET vdev_state = 'ONLINE' WHERE label IN ('tank-1', 'tank-2', 'backup-1')").run();
db.prepare(`
  INSERT INTO config (key, value, updated_at) VALUES ('pool_health', ?, unixepoch())
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
`).run(JSON.stringify({ tank: 'DEGRADED', backup: 'ONLINE' }));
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
			vdevs: [
				{ device: '/dev/sda1', state: 'ONLINE', read: 0, write: 0, cksum: 0 },
				{ device: '/dev/sdb1', state: 'ONLINE', read: 0, write: 0, cksum: 0 },
				{ device: '/dev/sdc1', state: 'FAULTED', read: 86, write: 0, cksum: 23, note: 'too many errors' },
			],
		},
		backup: { health: 'ONLINE', status_text: '', errors_text: 'No known data errors', vdevs: [] },
	}),
);

// Scheduled runs (#236) start a little after a minute boundary their task's cron
// names; the registry below is built from these instants, in UTC.
const minuteOf = (t: number) => Math.floor(t / 60) * 60;
const SCRUB_FIRED = minuteOf(now - 3 * H);
const CLOUDSYNC_FIRED = minuteOf(now - 16 * H);
const BACKUP_FIRED = minuteOf(now - 7 * H);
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

// The resilver also spun the pool up, exercising the shared lane's premise that
// "woke disk" means the same on a maintenance bar as on a process bar. Written
// as the zfs-source attribution queryMaintenanceSpans joins back to.
insertWake(db, {
	device: '/dev/sda',
	pool: 'tank',
	woken_at: now - 20 * H,
	attributions: [
		{
			process_name: 'ZFS resilver',
			pool: 'tank',
			read_count: 0,
			write_count: 0,
			first_event_at: now - 20 * H,
			last_event_at: now - 19 * H,
			confidence: 'high' as const,
			source: 'zfs' as const,
			is_primary: true,
		},
	],
});

// registerDisk stamps joined_at = now; backdate memberships to before the window
// so the 24h state history isn't clamped out as pre-membership 'nodata'.
db.prepare('UPDATE pool_memberships SET joined_at = ? WHERE left_at IS NULL').run(now - 25 * H);

const st = (device: string, tier: 'spinning' | 'low_power' | 'sleep', raw: string, hoursAgo: number) =>
	insertState(db, device, raw, tier, now - Math.round(hoursAgo * H));

// tank-4: spinning right up to the moment it left, which is what makes the
// stale row dangerous — the last thing observed is a perfectly healthy state.
st('/dev/sdf', 'spinning', 'IDLE_B', 24);
st('/dev/sdf', 'spinning', 'ACTIVE', 9);
db.prepare('UPDATE disks SET last_seen_at = ? WHERE serial = ?').run(now - 8 * H, 'tank-4');

// tank-1: noisy — wakes often.
st('/dev/sda', 'spinning', 'IDLE_B', 24);
st('/dev/sda', 'sleep', 'STANDBY_Z', 22.5);
st('/dev/sda', 'spinning', 'IDLE_B', 14);
st('/dev/sda', 'sleep', 'STANDBY_Z', 13);
st('/dev/sda', 'spinning', 'IDLE_B', 6);
st('/dev/sda', 'sleep', 'STANDBY_Z', 5);
st('/dev/sda', 'spinning', 'IDLE_B', 0.3);
// tank-2: healthy sleeper.
st('/dev/sdb', 'spinning', 'IDLE_B', 24);
st('/dev/sdb', 'sleep', 'STANDBY_Z', 23);
st('/dev/sdb', 'spinning', 'IDLE_B', 11);
// PowerChoice steps down through reduced-RPM idle before parking the motor, so
// the seed exercises the low_power tier that sits between spinning and standby.
st('/dev/sdb', 'low_power', 'IDLE_C', 10.5);
st('/dev/sdb', 'sleep', 'STANDBY_Z', 9);
// tank-3: mostly spinning, sleeps twice — gives the collapsed pool bar some
// windows where every drive is asleep.
st('/dev/sdc', 'spinning', 'IDLE_B', 24);
st('/dev/sdc', 'sleep', 'STANDBY_Z', 18);
st('/dev/sdc', 'spinning', 'IDLE_B', 12);
st('/dev/sdc', 'sleep', 'STANDBY_Z', 8);
st('/dev/sdc', 'spinning', 'IDLE_B', 1);
// backup-1: sleeps most of the day.
st('/dev/sdd', 'spinning', 'IDLE_B', 24);
st('/dev/sdd', 'sleep', 'STANDBY_Z', 20);
st('/dev/sdd', 'spinning', 'IDLE_B', 3);
st('/dev/sdd', 'sleep', 'STANDBY_Z', 2);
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

const PHP_FPM_IDENTITY = wakerIdentity({
	rawProcess: 'php-fpm',
	process: 'php-fpm',
	commandLine: 'php-fpm: pool www',
	parentProcess: 'php-fpm',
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
	samplePath: '/mnt/tank/media/movies',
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
	samplePath: '/mnt/tank/media/movies',
	knownCause: null,
});

// The opposite end: a kernel thread in the root cgroup, canonicalised to ''.
const NFSD_IDENTITY = wakerIdentity({
	rawProcess: 'nfsd',
	process: 'nfsd',
	commandLine: '',
	parentProcess: '',
	cgroupPath: '',
	samplePath: '/mnt/tank/media/tv',
	knownCause: 'nfsd',
});

// A day of wakes on tank-1 so the events/timeline views have volume; some
// attributed to a container so the Wake Causes card populates too.
for (let i = 0; i < 26; i++) {
	const attributions =
		i % 3 === 0
			? [
					{
						process_name: 'php-fpm',
						// container_id matters: the read model joins a wake to the IO session
						// it caused on the full identity, not the process name alone.
						container_id: 'c_nextcloud',
						container_name: NEXTCLOUD_CONTAINER,
						pool: 'tank',
						read_count: 0,
						write_count: 3,
						first_event_at: now - i * 1800 - 3,
						last_event_at: now - i * 1800 - 1,
						confidence: 'high' as const,
						is_primary: true,
						identity: PHP_FPM_IDENTITY,
					},
				]
			: i % 3 === 1
				? [
						{
							process_name: 'ZFS txg sync',
							pool: 'tank',
							read_count: 0,
							write_count: 0,
							first_event_at: now - i * 1800 - 2,
							last_event_at: now - i * 1800 - 2,
							confidence: 'high' as const,
							source: 'txg' as const,
							detail: `txg ${48_211 + i} · ${4 + i} KiB flushed`,
							is_primary: true,
						},
					]
				: i % 6 === 2
					? [
							{
								process_name: 'smartd',
								pool: 'tank',
								read_count: 0,
								write_count: 0,
								first_event_at: now - i * 1800 - 4,
								last_event_at: now - i * 1800 - 4,
								confidence: 'medium' as const,
								source: 'journal' as const,
								detail: 'smartd.service · Device: /dev/sda [SAT], SMART Usage Attribute: 194 changed',
								is_primary: true,
							},
						]
					: [];
	insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: now - i * 1800, attributions });
}
for (let i = 0; i < 5; i++) {
	insertWake(db, {
		device: '/dev/sdb',
		pool: 'tank',
		woken_at: now - i * 4000 - 100,
		attributions: [
			{
				process_name: 'smbd',
				pool: 'tank',
				read_count: 2,
				write_count: 0,
				first_event_at: now - i * 4000 - 103,
				last_event_at: now - i * 4000 - 101,
				confidence: 'medium' as const,
				is_primary: true,
				identity: SMBD_IDENTITY,
			},
		],
	});
}

// Two wakes covering both ends of the `unit` field.
for (const [i, identity] of [UNKNOWN_TOOL_IDENTITY, NFSD_IDENTITY].entries()) {
	const at = now - i * 5200 - 200;
	insertWake(db, {
		device: '/dev/sdc',
		pool: 'tank',
		woken_at: at,
		attributions: [
			{
				process_name: identity.process,
				pool: 'tank',
				read_count: 4,
				write_count: 0,
				first_event_at: at - 3,
				last_event_at: at - 1,
				confidence: 'medium' as const,
				is_primary: true,
				identity,
			},
		],
	});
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
	0,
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
	0,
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
	3,
	JSON.stringify([{ id: 'truenas-middlewared', specificity: 2 }]),
	62,
);

// Every program is already known to this install; one of them was reworded
// without any signature moving — the "updated guidance" half of the digest,
// which never triggers a re-match.
const kbContent = db.prepare(
	'INSERT OR REPLACE INTO kb_program_content (program_id, content_hash, created_at, updated_at) VALUES (?, ?, ?, ?)',
);
for (const p of programs) {
	// A stale hash on one program leaves the real boot-time content sync to
	// detect the rewording itself, rather than faking the result.
	const reworded = p.id === 'samba-smbd';
	kbContent.run(p.id, reworded ? 'demo-stale-hash' : programContentHash(p), now - 40 * H, now - 40 * H);
}

// Present as an install already running this build, so the boot re-match is the
// no-op it would be in production and the seeded digest survives.
setKbState(db, {
	[KB_SIGNATURE_FINGERPRINT]: signatureFingerprint,
	[KB_CONTENT_FINGERPRINT]: contentFingerprint,
});

// Continuous IO sessions (#84) for the timeline's PROCESS track. Some are timed
// to straddle a wake instant above and carry the same identity the wake was
// attributed to (php-fpm, smbd) — those are the runs that spun the pool up, and
// the track paints them as such. The rest are ordinary activity on a pool that
// was already awake, so the track has both to tell apart.
// Sessions resolve to an attribution identity (#78) so the process track can
// show the captured comm alongside the display name. `rawProcess` defaults to
// the process name — only middlewared actually presents under a different comm.
const ses = (
	process_name: string,
	container_name: string,
	pool: string,
	dataset: string | null,
	started_at: number,
	ended_at: number | null,
	identity?: Partial<IdentityFields>,
): IoSession => ({
	id: null,
	process_name,
	container_id: container_name ? `c_${container_name}` : '',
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
	identity: {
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
	},
});

const wakeSda = (i: number) => now - i * 1800; // matches the /dev/sda wakes above
const wakeSdb = (i: number) => now - i * 4000 - 100; // matches the /dev/sdb wakes above

flushIoSessions(db, [
	// Wakers: the attributed identity, running across the instant its wake was
	// recorded at (the access precedes the detected spin-up).
	// The captured facts are repeated from the wake attributions above so both
	// resolve to one identity row: a process that woke a pool and then kept
	// working is one thing, and the detail panel's totals only read correctly
	// (#171) if its sessions and its wakes hang off the same identity.
	ses('php-fpm', NEXTCLOUD_CONTAINER, 'tank', 'tank/nextcloud', wakeSda(18) - 30, wakeSda(18) + 210, PHP_FPM_IDENTITY),
	ses('php-fpm', NEXTCLOUD_CONTAINER, 'tank', 'tank/nextcloud', wakeSda(9) - 20, wakeSda(9) + 300, PHP_FPM_IDENTITY),
	ses('php-fpm', NEXTCLOUD_CONTAINER, 'tank', 'tank/nextcloud', wakeSda(3) - 15, wakeSda(3) + 120, PHP_FPM_IDENTITY),
	ses('smbd', '', 'tank', 'tank/media', wakeSdb(3) - 40, wakeSdb(3) + 600, SMBD_IDENTITY),
	// Ordinary activity on an already-awake pool — no wake attributed to these.
	ses('plexmediaserver', 'ix-plex-plex-1', 'tank', 'tank/media', now - 20 * H, now - 20 * H + 2400, {
		containerImage: 'plexinc/pms-docker:1.43.3.10828-00f62d37d',
		composeProject: 'ix-plex',
		composeService: 'plex',
	}),
	// A sidecar: the process name says "postgres" and nothing else, so the app
	// it belongs to is the only thing that makes the row legible.
	ses('postgres', 'ix-immich-pgvecto-1', 'tank', 'tank/db', now - 11 * H, now - 11 * H + 1800, {
		containerImage: 'ghcr.io/immich-app/postgres:18-vectorchord0.5.3',
		composeProject: 'ix-immich',
		composeService: 'pgvecto',
	}),
	ses('restic', 'backup', 'backup', 'backup/snapshots', BACKUP_FIRED + 25, BACKUP_FIRED + 5400),
	// A scheduled cloud sync that spun the pool up: violet bar, orange rim.
	ses('rclone', '', 'tank', 'tank/media', CLOUDSYNC_FIRED + 20, CLOUDSYNC_FIRED + 2400),
	ses('rclone', '', 'tank', 'tank/media', CLOUDSYNC_BY_HAND + 3, CLOUDSYNC_BY_HAND + 900),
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

insertWake(db, {
	device: '/dev/sdb',
	pool: 'tank',
	woken_at: CLOUDSYNC_FIRED + 30,
	attributions: [
		{
			process_name: 'rclone',
			pool: 'tank',
			dataset: 'tank/media',
			read_count: 120,
			write_count: 0,
			first_event_at: CLOUDSYNC_FIRED + 20,
			last_event_at: CLOUDSYNC_FIRED + 29,
			confidence: 'high' as const,
			source: 'file' as const,
			is_primary: true,
			identity: {
				rawProcess: 'rclone',
				commandLine: 'rclone sync /mnt/tank/media remote:media',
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
				samplePath: '/mnt/tank/media',
				knownCause: null,
				kbFingerprint: signatureFingerprint,
			},
		},
	],
});

const utcCron = (t: number, dow = '*') => {
	const d = new Date(t * 1000);
	const two = (n: number) => String(n).padStart(2, '0');
	return { minute: two(d.getUTCMinutes()), hour: two(d.getUTCHours()), dom: '*', month: '*', dow };
};
reconcileScheduledTasks(
	db,
	readRegistry({
		timezone: 'UTC',
		covered: ['scrub', 'cloudsync', 'cloud_backup'],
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
				datasets: ['tank/media'],
				schedule: utcCron(CLOUDSYNC_FIRED),
			},
			{
				kind: 'cloud_backup',
				id: 3,
				name: 'Nightly B2 backup',
				datasets: ['backup/snapshots'],
				schedule: utcCron(BACKUP_FIRED),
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
