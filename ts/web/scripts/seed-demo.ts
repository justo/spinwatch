// Seed a demo SpinWatch database for local dev, screenshots, and manual QA —
// no probe/NAS required. Populates two pools of drives with 24h of state
// history + coverage, a spread of wake events (some attributed), IO sessions for
// the process track, and a couple of alerts (one raised by the real rule engine,
// one imperative). Everything here is fictional example data.
//
//   DB_PATH=./demo.db bun run scripts/seed-demo.ts    # (from ts/web)
//   task web:seed                                      # writes ./demo.db
//
// Re-running recreates the target file from scratch. Refuses to touch the
// production default path.
import { existsSync, rmSync } from 'node:fs';
import { openDb, registerDisk, insertState, insertWake, raiseAlert, flushIoSessions } from '../src/db/index';
import type { IoSession } from '../src/db/index';
import { upsertConfig } from '../src/db/queries/config';
import { runAlertRules } from '../src/poller/alerts/engine';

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

// Drives across two pools.
const disks: { device: string; label: string; pool: string; model: string }[] = [
	{ device: '/dev/sda', label: 'tank-1', pool: 'tank', model: 'ST16000NM001G' },
	{ device: '/dev/sdb', label: 'tank-2', pool: 'tank', model: 'ST16000NM001G' },
	{ device: '/dev/sdc', label: 'tank-3', pool: 'tank', model: 'ST16000NM001G' },
	{ device: '/dev/sdd', label: 'backup-1', pool: 'backup', model: 'WDC WD80EFAX' },
];
for (const d of disks) registerDisk(db, { ...d, serial: d.label });

// registerDisk stamps joined_at = now; backdate memberships to before the window
// so the 24h state history isn't clamped out as pre-membership 'nodata'.
db.prepare('UPDATE pool_memberships SET joined_at = ? WHERE left_at IS NULL').run(now - 25 * H);

const st = (device: string, tier: 'spinning' | 'low_power' | 'sleep', raw: string, hoursAgo: number) =>
	insertState(db, device, raw, tier, now - Math.round(hoursAgo * H));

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
st('/dev/sdb', 'sleep', 'STANDBY_Z', 10.5);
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
						container_name: 'nextcloud',
						pool: 'tank',
						read_count: 0,
						write_count: 3,
						first_event_at: now - i * 1800 - 3,
						last_event_at: now - i * 1800 - 1,
						confidence: 'high' as const,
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
			},
		],
	});
}

// Continuous IO sessions (#84) for the timeline's PROCESS track. Some are timed
// to straddle a wake instant above and carry the same identity the wake was
// attributed to (php-fpm, smbd) — those are the runs that spun the pool up, and
// the track paints them as such. The rest are ordinary activity on a pool that
// was already awake, so the track has both to tell apart.
const ses = (
	process_name: string,
	container_name: string,
	pool: string,
	dataset: string | null,
	started_at: number,
	ended_at: number | null,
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
});

const wakeSda = (i: number) => now - i * 1800; // matches the /dev/sda wakes above
const wakeSdb = (i: number) => now - i * 4000 - 100; // matches the /dev/sdb wakes above

flushIoSessions(db, [
	// Wakers: the attributed identity, running across the instant its wake was
	// recorded at (the access precedes the detected spin-up).
	ses('php-fpm', 'nextcloud', 'tank', 'tank/nextcloud', wakeSda(18) - 30, wakeSda(18) + 210),
	ses('php-fpm', 'nextcloud', 'tank', 'tank/nextcloud', wakeSda(9) - 20, wakeSda(9) + 300),
	ses('php-fpm', 'nextcloud', 'tank', 'tank/nextcloud', wakeSda(3) - 15, wakeSda(3) + 120),
	ses('smbd', '', 'tank', 'tank/media', wakeSdb(3) - 40, wakeSdb(3) + 600),
	// Ordinary activity on an already-awake pool — no wake attributed to these.
	ses('plexmediaserver', 'media', 'tank', 'tank/media', now - 20 * H, now - 20 * H + 2400),
	ses('postgres', 'db', 'tank', 'tank/db', now - 11 * H, now - 11 * H + 1800),
	ses('restic', 'backup', 'backup', 'backup/snapshots', now - 7 * H, now - 7 * H + 5400),
	ses('syncthing', 'syncthing', 'tank', 'tank/sync', now - 900, null), // live
]);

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

const active = db.prepare('SELECT COUNT(*) AS n FROM alerts WHERE cleared_at IS NULL').get() as { n: number };
console.log(`seeded ${path}: ${disks.length} drives, alerts active=${active.n} (rule pass raised=${res.raised})`);
