// Seed a demo SpinWatch database for local dev, screenshots, and manual QA —
// no probe/NAS required. Populates two pools of drives with 24h of state
// history + coverage, a spread of wake events (some attributed), and a couple of
// alerts (one raised by the real rule engine, one imperative). Everything here
// is fictional example data.
//
//   DB_PATH=./demo.db bun run scripts/seed-demo.ts    # (from ts/web)
//   task web:seed                                      # writes ./demo.db
//
// Re-running recreates the target file from scratch. Refuses to touch the
// production default path.
import { existsSync, rmSync } from 'node:fs';
import { openDb, registerDisk, insertState, insertWake, raiseAlert, flushIoSessions } from '../src/db/index';
import type { IoSession } from '../src/db/index';
import type { IdentityFields } from '../src/db/identities';
import { upsertConfig } from '../src/db/queries/config';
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

// ── Knowledge-base digest (#78) ──────────────────────────────────────────────
// A completed re-match run with a few transitions, so the post-upgrade digest
// card has something to render for screenshots and manual QA. Mirrors what a
// real upgrade produces: previously-unknown identities recognised, one matched
// more specifically, and one program whose guidance was reworded.
const kbIdentity = (rawProcess: string, commandLine: string, cause: string | null) =>
	upsertIdentity(
		db,
		{
			rawProcess,
			commandLine,
			parentProcess: 'init',
			containerId: '',
			containerName: '',
			runtime: '',
			userId: 0,
			process: rawProcess,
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
	kbIdentity('asyncio_loop', '/usr/bin/python3 /usr/local/bin/middlewared', 'truenas-middlewared'),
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
	kbIdentity('smbd', '/usr/sbin/smbd --foreground', 'samba-smbd'),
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
	kbIdentity('python3', '/usr/bin/python3 /usr/local/bin/middlewared --debug', 'truenas-middlewared'),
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
upsertConfig(db, {
	kb_signature_fingerprint: signatureFingerprint,
	kb_content_fingerprint: contentFingerprint,
});

// ── Continuous IO sessions (#84) ─────────────────────────────────────────────
// Populates the timeline's process-activity track. `middlewared` is seeded under
// its captured comm so the tooltip can show the renamed form (#78): the user
// reads `middlewared` here but `asyncio_loop` in `ps`, and the tooltip is where
// those two get reconciled.
const identityOf = (
	rawProcess: string,
	process: string,
	commandLine: string,
	cause: string | null,
): IdentityFields => ({
	rawProcess,
	commandLine,
	parentProcess: 'init',
	containerId: '',
	containerName: '',
	runtime: '',
	userId: 0,
	process,
	samplePath: '/mnt/tank/demo',
	knownCause: cause,
	kbFingerprint: signatureFingerprint,
});

const MIDDLEWARED = identityOf(
	'asyncio_loop',
	'middlewared',
	'/usr/bin/python3 /usr/local/bin/middlewared',
	'truenas-middlewared',
);
const SMBD = identityOf('smbd', 'smbd', '/usr/sbin/smbd --foreground', 'samba-smbd');

const ioSession = (identity: IdentityFields, startHoursAgo: number, durMin: number, reads: number): IoSession => {
	const started = now - Math.round(startHoursAgo * H);
	return {
		id: null,
		process_name: identity.process,
		container_id: '',
		container_name: '',
		pool: 'tank',
		dataset: 'tank/demo',
		started_at: started,
		ended_at: started + durMin * 60,
		read_count: reads,
		write_count: 0,
		sample_count: Math.max(1, Math.round(durMin / 2)),
		active_seconds: durMin * 60,
		open: false,
		identity,
	};
};

const ioSessions: IoSession[] = [];
// A tight run of middlewared polls — merges into a cluster bar at 24h zoom, which
// is the shape the original report showed.
for (let i = 0; i < 8; i++) ioSessions.push(ioSession(MIDDLEWARED, 6 - i * 0.12, 2, 11));
// Spaced-out SMB activity, wide enough to stay individual bars.
for (let i = 0; i < 4; i++) ioSessions.push(ioSession(SMBD, 20 - i * 4, 25, 340 + i * 60));
flushIoSessions(db, ioSessions);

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
