// Poll loop: replaces the Go daemon. Runs in-process inside the Bun/Hono web
// server, talks to the spinwatch-probe over its Unix socket (or TCP), and
// writes disk state + wake events + attributions straight to SQLite.
//
// Lifecycle:
//   1. start the alert-engine schedule (independent of probe readiness — #124)
//   2. wait for probe to be reachable (exponential backoff)
//   3. fetch watch_paths from /info (used for fanotify attribution queries)
//   4. tick loop: GET /info → stamp contact → GET /drives → registerDisk →
//      detect transitions → write to DB
//   5. heartbeat loop: stamp daemon_status.last_ping at ping_interval_seconds
//   6. on stop(): clear all timers; in-flight requests are aborted

import type { Database } from 'bun:sqlite';
import type { EventStream } from '../stream';
import type { ProbeClient, Drive, ProbeInfo, CompatCheck } from './probe-client';
import { StateTracker, isSleep, type Transition } from './state-machine';
import { isUnreadable } from '@spinwatch/shared';
import { buildAttributions, selectPrimary } from './attribution';
import { buildZfsAttributions } from './attribution/causes/zfs';
import { buildTxgAttributions } from './attribution/causes/txg';
import { buildJournalAttributions } from './attribution/causes/journal';
import { startSampler, readContinuousConfig, type SamplerHandle } from './sampler';
import { applyVdevState, vdevReadingsByDisk } from './vdevState';
import { recordMaintenance, closeDanglingMaintenance } from './maintenance';
import { runAlertRules } from './alerts/engine';
import { createAttributionHealth, type AttributionHealth } from './attribution-health';
import { matchSpec, resolveTier } from '@spinwatch/hdddb';
import {
	registerDisk,
	insertState,
	insertWake,
	getConfig,
	raiseAlert,
	clearAlertsForRule,
	startSession,
	touchSession,
	endSession,
	pruneRetention,
	pruneIoSessions,
	reconcileOpenIoSessions,
	type WakeAttribution,
} from '../db';
import { getAlert } from '../db/queries/alerts';

const DEFAULTS = {
	pollIntervalSeconds: 30,
	pingIntervalSeconds: 5,
	attributionWindowSeconds: 30,
	attributionHighThresholdSeconds: 2,
	retentionDays: 0, // 0 = keep forever (no pruning)
	fatraceEnabled: true,
} as const;

const PROBE_READY_MIN_BACKOFF_MS = 1_000;
const PROBE_READY_MAX_BACKOFF_MS = 30_000;

// How often the retention prune runs. Daily is ample — retention is measured in
// days, so a finer cadence would only add churn.
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1_000;

// How long a fetched preflight report is trusted before being re-fetched. The
// report cannot change without a probe restart, and a restart normally shows up
// as a changed verdict — this is only the self-heal for a host that changed
// while the verdict stayed the same.
const COMPAT_REFRESH_MS = 10 * 60 * 1_000;

type Config = {
	pollIntervalSeconds: number;
	pingIntervalSeconds: number;
	attributionWindowSeconds: number;
	attributionHighThresholdSeconds: number;
	retentionDays: number;
	fatraceEnabled: boolean;
};

// A wake transition collected during a tick, before grouping. `pool` is carried
// so the group can attribute once (attribution is pool-scoped) and record the
// drive as a member of that pool's wake.
type WakeMember = { device: string; pool: string | null; diskId: number };

type Logger = {
	info: (msg: string, fields?: Record<string, unknown>) => void;
	warn: (msg: string, fields?: Record<string, unknown>) => void;
	error: (msg: string, fields?: Record<string, unknown>) => void;
};

const defaultLogger: Logger = {
	info: (m, f) => console.log(JSON.stringify({ level: 'info', msg: m, ...f })),
	warn: (m, f) => console.log(JSON.stringify({ level: 'warn', msg: m, ...f })),
	error: (m, f) => console.log(JSON.stringify({ level: 'error', msg: m, ...f })),
};

export type PollerOptions = {
	db: Database;
	stream: EventStream;
	probe: ProbeClient;
	// POLL_INTERVAL_SECONDS env override; 0/undef = use DB config.
	intervalOverrideSeconds?: number;
	log?: Logger;
};

export type PollerHandle = {
	stop: () => Promise<void>;
	started: Promise<void>; // resolves once the probe is ready and the first tick completes
	// Opens a fresh coverage session, abandoning the one this loop was holding.
	// Called after database maintenance replaces or resets the database: the cached
	// sessionId refers to a `daemon_sessions` row that a reset has deleted (the
	// heartbeat then updates nothing, and the timeline shows a permanent gap) or
	// that an import has replaced with unrelated history (the heartbeat then
	// drags a months-old session's coverage into the present).
	renewSession: () => void;
};

export function startPoller(opts: PollerOptions): PollerHandle {
	const log = opts.log ?? defaultLogger;

	const ac = new AbortController();
	const tracker = new StateTracker();

	let pollTimer: ReturnType<typeof setTimeout> | null = null;
	let pingTimer: ReturnType<typeof setInterval> | null = null;
	let pruneTimer: ReturnType<typeof setInterval> | null = null;
	let alertsTimer: ReturnType<typeof setTimeout> | null = null;
	// Consecutive-failure counters for the probe's attribution endpoints, stamped
	// to config for the attribution_failing rule (#124).
	const attributionHealth = createAttributionHealth(opts.db);
	// One-shot guard so an older probe without GET /pools doesn't warn every tick.
	let poolsFetchWarned = false;
	// Latched so a probe stuck in diagnostic mode logs once, not once per tick.
	// Reset when compat recovers, so a later relapse is logged again.
	let compatWarned = false;
	// Last compat verdict we fetched the full report for, and when. The report
	// is immutable for a probe's lifetime, so these keep /diagnostics off the
	// per-tick path. See recordCompat.
	let compatSignature: string | null = null;
	let compatFetchedAt = 0;
	// One-shot guard for a /diagnostics fetch that keeps failing (older probe,
	// bad API key). Cleared on the next success so a later relapse is logged.
	let diagnosticsFetchWarned = false;
	// Whether the probe is currently able to record. False only in diagnostic
	// mode; read by the heartbeat to decide whether to claim coverage.
	let recording = true;
	let stopped = false;
	let watchPaths: string[] = [];
	let mountTable: Record<string, string> = {};
	let sampler: SamplerHandle | null = null;
	// Pools abandoned after a topology change was detected mid-session (a drive
	// swapped under a live device path). Once a pool is here we stop writing any
	// of its devices' state until the app is restarted — the supported recovery
	// for pool changes (see #80/#81). Keyed by pool name, or `dev:<path>` for
	// pool-less (allowlist) devices.
	const abandonedPools = new Set<string>();
	// Coverage session for this poll-loop lifetime. Opened once the probe is
	// reachable and we begin observing; the heartbeat keeps last_seen_at fresh so
	// a hard kill still bounds coverage to within one ping interval. See #61.
	let sessionId: number | null = null;

	let startedResolve!: () => void;
	let startedReject!: (e: unknown) => void;
	const started = new Promise<void>((res, rej) => {
		startedResolve = res;
		startedReject = rej;
	});

	const start = async () => {
		try {
			// A restart is the documented resolution for topology-change alerts:
			// monitoring resumes fresh (abandonedPools starts empty), so clear any
			// left active by a previous run. Imperative alerts are never touched by
			// the engine's reconcile, so this is their designated clear path (#125).
			try {
				const cleared = clearAlertsForRule(opts.db, 'topology_change');
				if (cleared > 0) log.info('cleared topology-change alerts on startup', { count: cleared });
			} catch (e) {
				log.warn('failed to clear topology-change alerts on startup', { err: errString(e) });
			}

			// Alerts evaluate on their own schedule from this point on — never gated
			// on probe readiness. A probe that never comes up after boot must still
			// raise probe_unreachable, and active alerts must keep reconciling
			// through outages (#124). The first pass runs after one interval, not
			// immediately: probe_last_contact persists across restarts, so an
			// immediate pass on a normal reboot would flag staleness the first
			// successful tick is about to erase.
			scheduleAlerts();

			await waitForProbe(opts.probe, ac.signal, log);
			if (ac.signal.aborted) return;

			// Fetch watch_paths up front. These constrain /events/query to ZFS mount
			// points so attribution doesn't leak unrelated filesystem activity.
			try {
				const info = await opts.probe.info(ac.signal);
				watchPaths = info.watch_paths ?? [];
				mountTable = info.mount_table ?? {};
				log.info('probe watch paths', {
					paths: watchPaths,
					datasets: Object.keys(mountTable).length,
				});
			} catch (e) {
				log.warn('probe /info failed at startup; attribution may be limited', {
					err: errString(e),
				});
			}

			// First tick runs immediately so initial state is recorded without
			// waiting a full interval.
			await tick();

			// Open the coverage session now that we're observing. The first-tick
			// state rows above sit inside this session's window.
			sessionId = startSession(opts.db);

			startedResolve();

			// Finalize any io_sessions left open by an unclean shutdown before the
			// sampler opens new ones (issue #84 crash safety).
			try {
				const finalized = reconcileOpenIoSessions(opts.db);
				if (finalized > 0) log.info('finalized dangling io_sessions on restart', { count: finalized });
			} catch (e) {
				log.warn('io_sessions reconcile failed', { err: errString(e) });
			}

			// The same crash-safety problem for maintenance spans (#210): a scrub
			// running when the process died would otherwise stay open forever and
			// paint across the whole outage.
			try {
				const closed = closeDanglingMaintenance(opts.db);
				if (closed > 0) log.info('closed dangling maintenance spans on restart', { count: closed });
			} catch (e) {
				log.warn('maintenance reconcile failed', { err: errString(e) });
			}

			// Continuous IO attribution runs on its own cadence beside the poll loop,
			// gated on continuous_attribution_enabled (default off).
			sampler = startSampler({
				db: opts.db,
				probe: opts.probe,
				signal: ac.signal,
				watchPaths: () => watchPaths,
				mountTable: () => mountTable,
				log,
			});

			schedulePoll();
			schedulePing();
			schedulePrune();
		} catch (e) {
			startedReject(e);
		}
	};

	// A tick that throws must never escape this callback: an unhandled rejection
	// here takes the whole process down, and on restart every drive's first
	// observation has `from === ''`, which is not a wake — so a crash mid-wake
	// loses that wake permanently rather than retrying it. Degrade to a logged
	// error and keep the schedule alive, matching scheduleAlerts below.
	const schedulePoll = () => {
		if (stopped) return;
		pollTimer = setTimeout(async () => {
			try {
				await tick();
			} catch (e) {
				log.error('poll tick failed', { err: errString(e) });
			}
			schedulePoll();
		}, pollIntervalSec() * 1_000);
	};

	// The alert engine's own cadence, matching the poll interval but independent
	// of the poll lifecycle — it runs during the startup probe wait and through
	// probe outages alike (#124).
	const scheduleAlerts = () => {
		if (stopped) return;
		alertsTimer = setTimeout(() => {
			try {
				runAlertRules(opts.db, { stream: opts.stream, log });
			} catch (e) {
				log.warn('alert rule pass failed', { err: errString(e) });
			}
			scheduleAlerts();
		}, pollIntervalSec() * 1_000);
	};

	const pollIntervalSec = (): number =>
		opts.intervalOverrideSeconds && opts.intervalOverrideSeconds > 0
			? opts.intervalOverrideSeconds
			: readConfig(opts.db).pollIntervalSeconds;

	const schedulePing = () => {
		const cfg = readConfig(opts.db);
		const stamp = () => {
			try {
				opts.db
					.prepare(`
          INSERT INTO daemon_status (id, last_ping) VALUES (1, unixepoch())
          ON CONFLICT(id) DO UPDATE SET last_ping = excluded.last_ping
        `)
					.run();
				// Surface effective fatrace state (null = disabled, [] = enabled but no
				// pools, [...] = enabled with paths). Read by /api/daemon and by the
				// attribution_no_paths alert rule (#124).
				const cur = readConfig(opts.db);
				const effectivePaths: string[] | null = cur.fatraceEnabled ? watchPaths : null;
				opts.db
					.prepare(`
          INSERT INTO config (key, value, updated_at)
          VALUES ('daemon_fatrace_paths', ?, unixepoch())
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `)
					.run(JSON.stringify(effectivePaths));
				// Keep the coverage session's last_seen_at fresh; this is what bounds a
				// gap after a hard kill (no graceful endSession runs).
				//
				// Not while the probe is in diagnostic mode: the loop is alive but
				// recording nothing, and coverage is what tells the timeline to draw
				// a gap instead of extending the last known state across a window we
				// never observed. Claiming coverage there would paint every drive as
				// holding its last state for the whole outage. (daemon_status above
				// still stamps — the poll loop genuinely *is* running, which is a
				// different question and what the System page reports.)
				if (sessionId !== null && recording) touchSession(opts.db, sessionId);
			} catch (e) {
				log.warn('heartbeat write failed', { err: errString(e) });
			}
		};
		stamp(); // immediate stamp on start
		pingTimer = setInterval(stamp, cfg.pingIntervalSeconds * 1_000);
	};

	// Enforce data retention: drop disk_states/wake_events older than
	// retention_days. Runs once on start (to catch a backlog after downtime) then
	// daily. Pruning is best-effort — a failure is logged and retried next tick.
	const schedulePrune = () => {
		const prune = () => {
			const { retentionDays } = readConfig(opts.db);
			try {
				const { states, wakes } = pruneRetention(opts.db, retentionDays);
				if (states > 0 || wakes > 0) {
					log.info('pruned expired records', {
						retention_days: retentionDays,
						disk_states: states,
						wake_events: wakes,
					});
				}
			} catch (e) {
				log.warn('retention prune failed', { err: errString(e) });
			}
			// io_sessions carry their own (shorter) retention — dense, diagnostic data.
			try {
				const { retentionDays: contDays } = readContinuousConfig(opts.db);
				const sessions = pruneIoSessions(opts.db, contDays);
				if (sessions > 0) {
					log.info('pruned expired io_sessions', {
						retention_days: contDays,
						io_sessions: sessions,
					});
				}
			} catch (e) {
				log.warn('io_sessions prune failed', { err: errString(e) });
			}
		};
		prune(); // immediate prune on start
		pruneTimer = setInterval(prune, PRUNE_INTERVAL_MS);
	};

	// tick: fetch /drives, track transitions, record state + wakes. Returns early
	// when the probe is unreachable — alert evaluation is not part of the tick;
	// it runs on its own schedule (scheduleAlerts) precisely so probe outages
	// can't starve it (#124).
	// recordCompat persists the probe's preflight verdict and returns whether the
	// tick should continue into the functional endpoints.
	//
	// The check list comes from /diagnostics, which carries the full report and
	// the full report. That report is a *startup snapshot* on the probe — it
	// cannot change until the probe restarts — so fetching it every tick would
	// be pure waste. It is fetched when the verdict changes (which is what a
	// restart against a changed host looks like), when nothing is stored yet, or
	// after REFRESH_MS as a self-heal for the case a host changed under a probe
	// whose verdict happened to stay the same.
	const recordCompat = async (info: ProbeInfo): Promise<boolean> => {
		const setConfig = (key: string, value: string) => {
			opts.db
				.prepare(`
          INSERT INTO config (key, value, updated_at)
          VALUES (?, ?, unixepoch())
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `)
				.run(key, value);
		};
		const storedChecks = (): string | undefined =>
			(
				opts.db.prepare(`SELECT value FROM config WHERE key='probe_compat_checks'`).get() as
					| { value: string }
					| undefined
			)?.value;

		try {
			// A probe predating #33 sends no compat block. That is "no verdict",
			// not "failing" — clear the keys so no rule fires and no stale
			// diagnostics view lingers after a downgrade.
			if (!info.compat) {
				opts.db.prepare(`DELETE FROM config WHERE key IN ('probe_compat_ok', 'probe_compat_checks')`).run();
				compatWarned = false;
				compatSignature = null;
				recording = true;
				return true;
			}

			const ok = info.compat.ok;
			setConfig('probe_compat_ok', ok ? '1' : '0');
			recording = ok;

			const signature = `${ok}:${info.compat.warn ?? false}`;
			const stale = Date.now() - compatFetchedAt > COMPAT_REFRESH_MS;
			if (signature !== compatSignature || storedChecks() === undefined || stale) {
				let checks: CompatCheck[] = [];
				let fetched = false;
				try {
					checks = (await opts.probe.diagnostics(ac.signal)).checks ?? [];
					fetched = true;
				} catch (e) {
					// Keep the verdict even without the detail — "something core is
					// broken" is still the right thing to alert on and render.
					//
					// Latched: a failing fetch deliberately does not advance the
					// signature, so it is retried every tick — without the latch a
					// probe that never serves /diagnostics (an older one, or a bad
					// API key) would warn forever at poll cadence.
					if (!ac.signal.aborted && !diagnosticsFetchWarned) {
						diagnosticsFetchWarned = true;
						log.warn('probe /diagnostics failed; compat detail unavailable', { err: errString(e) });
					}
				}
				if (fetched) {
					setConfig('probe_compat_checks', JSON.stringify(checks));
					compatSignature = signature;
					compatFetchedAt = Date.now();
					diagnosticsFetchWarned = false;
				} else if (storedChecks() === undefined) {
					// Nothing stored and nothing fetched: record an empty list so
					// the read model can tell "no detail" from "never asked".
					setConfig('probe_compat_checks', '[]');
				}

				if (!ok && !compatWarned) {
					compatWarned = true;
					log.error('probe is in diagnostic mode; drive polling is suspended', {
						failed: checks.filter(c => c.status === 'fail').map(c => c.name),
					});
				}
			}

			if (ok) {
				compatWarned = false;
				return true;
			}
			return false;
		} catch (e) {
			log.warn('failed to record probe compat state', { err: errString(e) });
			// Unknown state: don't block the tick on a bookkeeping failure. Since
			// we go on to poll and record, claim coverage to match — leaving this
			// false would gap the timeline over a window we did observe.
			recording = true;
			return true;
		}
	};

	// recordMaintenanceForPools asks the probe which maintenance tasks are
	// running on each pool and folds the answer into spans. Best-effort per
	// pool: one unreadable pool must not cost the others their spans.
	const recordMaintenanceForPools = async (poolNames: string[], windowSeconds: number) => {
		const nowUnix = Math.floor(Date.now() / 1000);
		for (const pool of poolNames) {
			try {
				const activities = await opts.probe.zfsActivity(nowUnix, Math.max(windowSeconds, 60), pool, ac.signal);
				// Newest sighting per kind, from the sample's own timestamp. The probe
				// answers with everything in a window either side of the instant asked
				// about, so "there is a sample" is not "it is running right now" — the
				// newest one is as close as this gets, and it is what a span's end is
				// eventually written from.
				const seen = new Map<string, number>();
				for (const a of activities) {
					const at = Math.floor(new Date(a.at).getTime() / 1000);
					if (!Number.isFinite(at)) continue;
					seen.set(a.kind, Math.max(seen.get(a.kind) ?? at, at));
				}
				recordMaintenance(opts.db, pool, seen);
			} catch (e) {
				if (!ac.signal.aborted) {
					log.warn('maintenance sampling failed for pool', { pool, err: errString(e) });
				}
			}
		}
	};

	const tick = async () => {
		if (stopped) return;
		const cfg = readConfig(opts.db);

		// /info first, before /drives. Contact is stamped from *this* call, not
		// from /drives, and the ordering is load-bearing (#33): a probe in
		// diagnostic mode answers /info but 503s /drives. Stamping from /drives
		// would let probe_last_contact go stale on a probe that is demonstrably
		// up — firing probe_unreachable (wrong diagnosis) while suppressing
		// probe_incompatible (right diagnosis) via probeContactIsFresh. Exactly
		// inverted from what the operator needs.
		//
		// /info rather than /health since #88: /health is now a bare 200 carrying
		// no compat verdict, and the tick needs the verdict. One consequence worth
		// knowing — /info is authenticated where /health is exempt, so a bad
		// PROBE_API_KEY now reads as probe_unreachable rather than stamping contact
		// off a liveness ping the loop cannot actually act on.
		let info: ProbeInfo;
		try {
			info = await opts.probe.info(ac.signal);
		} catch (e) {
			if (!ac.signal.aborted) {
				log.warn('probe /info failed; skipping poll', { err: errString(e) });
			}
			return;
		}

		// Stamp successful contact where rules can read it (config snapshot) — the
		// probe_unreachable rule alerts on this going stale.
		try {
			opts.db
				.prepare(`
          INSERT INTO config (key, value, updated_at)
          VALUES ('probe_last_contact', ?, unixepoch())
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `)
				.run(String(Math.floor(Date.now() / 1000)));
		} catch (e) {
			log.warn('failed to stamp probe contact', { err: errString(e) });
		}

		// Placement facts (#130) — which monitored pools host the Docker data-root,
		// the system dataset or app configs. Stamped like pool_health so the rule
		// reads a config snapshot rather than reaching for the probe itself.
		//
		// An older probe omits the field entirely; the stale row is deleted rather
		// than left standing, because a downgrade must not keep an alert alive on
		// facts nothing can re-confirm.
		try {
			if (Array.isArray(info.placement)) {
				opts.db
					.prepare(`
            INSERT INTO config (key, value, updated_at)
            VALUES ('pool_placement', ?, unixepoch())
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
          `)
					.run(JSON.stringify(info.placement));
			} else {
				opts.db.prepare("DELETE FROM config WHERE key = 'pool_placement'").run();
			}
		} catch (e) {
			log.warn('failed to stamp placement facts', { err: errString(e) });
		}

		// A probe that failed preflight serves 503 on every functional endpoint.
		// Polling them anyway would log a failure per endpoint per tick and record
		// nothing; the compat state persisted here is what probe_incompatible and
		// the frontend diagnostics view read instead.
		const compatOk = await recordCompat(info);
		if (!compatOk) return;

		let drives: Drive[];
		try {
			drives = await opts.probe.drives(ac.signal);
		} catch (e) {
			if (!ac.signal.aborted) {
				log.warn('probe /drives failed; skipping poll', { err: errString(e) });
			}
			return;
		}

		// Pool health for the pool_health rule (#126). Best-effort: a probe
		// predating GET /pools 404s here every tick, so warn only once.
		try {
			const pools = await opts.probe.pools(ac.signal);
			opts.db
				.prepare(`
          INSERT INTO config (key, value, updated_at)
          VALUES ('pool_health', ?, unixepoch())
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `)
				.run(JSON.stringify(Object.fromEntries(pools.map(p => [p.name, p.health]))));

			// Per-drive ZFS state (#209). Pool health alone cannot name the drive
			// in trouble, and a pool rebuilding after a fault reads ONLINE — so
			// without this the one moment a drive is provably failing is the
			// moment the UI looks healthiest.
			applyVdevState(opts.db, vdevReadingsByDisk(pools));

			// Everything else GET /pools returned, in one record per pool (#209):
			// the prose zpool writes to explain a state, and the leaf devices
			// behind it. `pool_health` above stays a flat name → state map — it is
			// the #126 rule's tested contract and predates all of this.
			opts.db
				.prepare(`
          INSERT INTO config (key, value, updated_at)
          VALUES ('pool_status', ?, unixepoch())
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `)
				.run(
					JSON.stringify(
						Object.fromEntries(
							pools.map(p => [
								p.name,
								{
									health: p.health,
									status_text: p.status_text ?? '',
									errors_text: p.errors_text ?? '',
									vdevs: p.vdevs ?? [],
								},
							]),
						),
					),
				);

			// ZFS maintenance as spans (#210). Sampled here rather than in the
			// continuous sampler, which is gated behind
			// continuous_attribution_enabled (default off) — a six-hour scrub with
			// no explanation is exactly what a default install should not have.
			// One /zfs/activity call per pool per tick is cheap.
			await recordMaintenanceForPools(
				pools.map(p => p.name),
				cfg.pollIntervalSeconds,
			);
		} catch (e) {
			if (!ac.signal.aborted && !poolsFetchWarned) {
				poolsFetchWarned = true;
				log.warn('probe /pools failed; pool-health alerts inactive', { err: errString(e) });
			}
		}

		// Forget devices that vanished between ticks so a re-appearance produces
		// a fresh first-observation Transition rather than firing on stale state.
		const currentDevices = new Set(drives.map(d => d.device));
		for (const dev of tracker.knownDevices()) {
			if (!currentDevices.has(dev)) tracker.forget(dev);
		}

		const now = new Date();
		// Wake transitions seen this tick, grouped after the loop. Attribution is
		// pool-scoped, so drives on the same pool that woke this same tick collapse
		// into one pool wake event (its members are the drives that actually woke,
		// be that one or all of them) — see #23.
		const wakeMembers: WakeMember[] = [];

		for (const d of drives) {
			const pk = poolKeyOf(d.pool, d.device);

			// Topology safety. Pool discovery is frozen at probe startup (#80/#81), so
			// a drive hot-swapped into a live /dev/sdX path keeps the old path's pool
			// and is reported with the *new* drive's serial. Writing it would open a
			// second membership for the path and mix two drives' history under one
			// disk_id — silent DB corruption. When the serial behind a path changes
			// mid-session, abandon the whole pool: log it and stop monitoring until an
			// operator restarts the app.
			if (abandonedPools.has(pk)) continue;
			if (tracker.swappedSerial(d.device, d.serial || '')) {
				abandonedPools.add(pk);
				tracker.forget(d.device);
				log.error('drive identity changed under a live device path — pool monitoring stopped until restart', {
					device: d.device,
					pool: d.pool ?? null,
					serial: d.serial || null,
				});
				// Surface as a user-facing alert. Imperative (not rule-derived): the
				// engine never clears it, so it persists until the operator restarts.
				try {
					const res = raiseAlert(opts.db, {
						key: `topology_change:${pk}`,
						rule: 'topology_change',
						severity: 'critical',
						title: `Pool monitoring stopped: ${d.pool ?? d.device}`,
						detail:
							'A drive changed identity under a live device path. Restart SpinWatch after resolving the hardware change.',
						context: { pool: d.pool ?? null, device: d.device, serial: d.serial || null },
					});
					if ((res.created || res.changed) && res.id) {
						const alert = getAlert(opts.db, res.id);
						if (alert) opts.stream.emit('alert', alert);
					}
				} catch (e) {
					log.warn('failed to raise topology-change alert', { err: errString(e) });
				}
				continue;
			}

			try {
				registerDisk(opts.db, {
					device: d.device,
					pool: d.pool ?? null,
					model: d.model || null,
					serial: d.serial || null,
					spec_id: matchSpec(d.model).match,
				});
			} catch (e) {
				log.warn('registerDisk failed', { device: d.device, err: errString(e) });
				continue;
			}

			const tr = tracker.observe(d.device, d.state, now);
			if (!tr) continue;

			const diskId = recordTransition(tr, d);
			if (diskId === null) continue;

			// Wake only when the previous state was a sleep state AND the new one
			// is positively known not to be. The very first observation
			// (from === '') is never a wake, and neither is sleep → UNREADABLE:
			// the drive did not necessarily spin up, we merely stopped being
			// able to read it, and logging a wake there invents an event with a
			// timestamp nobody can check (#204).
			//
			// The cost is a genuinely missed wake when a drive sleeps, goes
			// unreadable, and wakes while still unreadable. That is the right
			// trade: a missing row is a gap, a fabricated one is a lie.
			if (isSleep(tr.from) && !isUnreadable(tr.to)) {
				wakeMembers.push({ device: tr.device, pool: d.pool ?? null, diskId });
			}
		}

		if (wakeMembers.length > 0) await handleWakes(wakeMembers, now, cfg);
	};

	// recordTransition persists a state change and emits it over SSE. Returns the
	// disk_id, or null if the write failed (the tick skips this drive's wake).
	const recordTransition = (tr: Transition, drive: Drive): number | null => {
		const spec = matchSpec(drive.model);
		const tier = resolveTier(tr.to, spec);
		const ts = Math.floor(tr.at.getTime() / 1000);

		let diskId: number;
		try {
			diskId = insertState(opts.db, tr.device, tr.to, tier, ts);
		} catch (e) {
			log.warn('insertState failed', { device: tr.device, err: errString(e) });
			return null;
		}

		log.info('state change', { device: tr.device, from: tr.from, to: tr.to, tier });
		opts.stream.emit('state', {
			disk_id: diskId,
			device: tr.device,
			raw_state: tr.to,
			tier,
			recorded_at: ts,
		});
		return diskId;
	};

	// handleWakes groups the tick's wake transitions into one event per pool. The
	// grouping key is (pool, tick): drives that woke in this same tick and share a
	// pool become one pool wake event, carrying whichever drives actually woke as
	// its members (#23). Pool-less drives key by their own device so each stays an
	// independent single-drive wake.
	//
	// Edge case: if a poll tick boundary falls in the middle of a multi-drive
	// spin-up (drives issue ATA commands ms apart), the wakes land in adjacent
	// ticks and produce two events instead of one. Vanishingly rare at a 30s poll
	// interval; both events get the same pool-scoped attribution regardless.
	const handleWakes = async (members: WakeMember[], now: Date, cfg: Config) => {
		const ts = Math.floor(now.getTime() / 1000);

		const groups = new Map<string, WakeMember[]>();
		for (const m of members) {
			const key = poolKeyOf(m.pool, m.device);
			const list = groups.get(key);
			if (list) list.push(m);
			else groups.set(key, [m]);
		}

		for (const group of groups.values()) {
			const pool = group[0]!.pool; // shared across the group by construction

			// Independent cause sources, all pool-scoped so we attribute once per
			// group rather than per member drive: file events (fanotify), ZFS
			// maintenance tasks (scrub/resilver/trim), ZFS txg flushes (pending
			// writes), and host-daemon activity from the journal (smartd, middlewared,
			// zed, …). selectPrimary picks the single primary cause across all of them.
			const [fileAttrs, zfsAttrs, txgAttrs, journalAttrs] = await Promise.all([
				cfg.fatraceEnabled
					? fetchAttributions(
							opts.probe,
							now,
							cfg.attributionWindowSeconds,
							watchPaths,
							pool,
							{ highThresholdSeconds: cfg.attributionHighThresholdSeconds, mountTable },
							ac.signal,
							log,
							attributionHealth,
						)
					: Promise.resolve([] as WakeAttribution[]),
				fetchZfsAttributions(opts.probe, now, cfg.attributionWindowSeconds, pool, ac.signal, log, attributionHealth),
				fetchTxgAttributions(opts.probe, now, cfg.attributionWindowSeconds, pool, ac.signal, log, attributionHealth),
				fetchJournalAttributions(
					opts.probe,
					now,
					cfg.attributionWindowSeconds,
					pool,
					ac.signal,
					log,
					attributionHealth,
				),
			]);
			const attrs = selectPrimary([...fileAttrs, ...zfsAttrs, ...txgAttrs, ...journalAttrs]);

			let wokenAt: number;
			let wakeEventId: number;
			try {
				const result = insertWake(opts.db, {
					pool,
					woken_at: ts,
					disks: group.map(m => ({ device: m.device })),
					attributions: attrs,
				});
				wokenAt = result.wokenAt;
				wakeEventId = result.wakeEventId;
			} catch (e) {
				log.warn('insertWake failed', { devices: group.map(m => m.device), err: errString(e) });
				continue;
			}

			const placeholders = group.map(() => '?').join(',');
			const labelRows = opts.db
				.prepare(`SELECT id, label FROM disks WHERE id IN (${placeholders})`)
				.all(...group.map(m => m.diskId)) as { id: number; label: string | null }[];
			const labelMap = new Map(labelRows.map(r => [r.id, r.label]));
			const memberPayload = group.map(m => ({
				disk_id: m.diskId,
				device: m.device,
				label: labelMap.get(m.diskId) ?? null,
			}));

			log.info('drive woke', { devices: group.map(m => m.device), attributions: attrs.length });
			opts.stream.emit('wake', wakeStreamPayload(wakeEventId, pool, wokenAt, memberPayload, attrs));
		}
	};

	start();

	const stop = async () => {
		if (stopped) return;
		stopped = true;
		ac.abort();
		// Finalize live io_sessions before the DB closes (issue #84).
		if (sampler) {
			try {
				sampler.stop();
			} catch {
				/* DB may be closing */
			}
		}
		if (pollTimer) clearTimeout(pollTimer);
		if (pingTimer) clearInterval(pingTimer);
		if (pruneTimer) clearInterval(pruneTimer);
		if (alertsTimer) clearTimeout(alertsTimer);
		pollTimer = null;
		pingTimer = null;
		pruneTimer = null;
		alertsTimer = null;
		// Graceful shutdown: stamp a precise ended_at so coverage ends exactly here
		// rather than at the last heartbeat.
		if (sessionId !== null) {
			try {
				endSession(opts.db, sessionId);
			} catch {
				/* DB may be closing */
			}
		}
	};

	// Deliberately does NOT endSession() the old id: after a reset that row no
	// longer exists, and after an import it belongs to restored history that this
	// process never observed. Dropping the reference is the whole point.
	const renewSession = () => {
		if (sessionId === null) return; // loop hasn't opened one yet; it will
		try {
			sessionId = startSession(opts.db);
		} catch (err) {
			log.warn(`could not open a new coverage session after a database change: ${err}`);
		}
	};

	return { stop, started, renewSession };
}

// waitForProbe polls /health until it succeeds, using exponential backoff
// capped at 30s. Returns when the probe is reachable or when ctx is aborted.
//
// /health, not /drives: readiness means "the probe is answering", and a probe in
// diagnostic mode answers /health while 503ing everything else (#33). Waiting on
// /drives would spin here forever against a probe that is up and has a precise
// explanation to give — the loop would never start, so the compat state would
// never be recorded and the UI could never show why.
//
// This is the one place /health is still the right call after #88: readiness
// genuinely is just "answering", and an unauthenticated bare 200 is both the
// cheapest such signal and the one that cannot fail on a credentials problem
// before the loop has had a chance to report anything at all.
async function waitForProbe(probe: ProbeClient, signal: AbortSignal, log: Logger): Promise<void> {
	let backoff = PROBE_READY_MIN_BACKOFF_MS;
	while (!signal.aborted) {
		try {
			await probe.health(signal);
			log.info('probe ready', { transport: probe.describe() });
			return;
		} catch (e) {
			if (signal.aborted) return;
			log.warn('waiting for probe', { err: errString(e), retry_in_ms: backoff });
			await sleep(backoff, signal);
			backoff = Math.min(backoff * 2, PROBE_READY_MAX_BACKOFF_MS);
		}
	}
}

async function fetchAttributions(
	probe: ProbeClient,
	wakeAt: Date,
	windowSeconds: number,
	watchPaths: string[],
	pool: string | null,
	opts: { highThresholdSeconds: number; mountTable: Record<string, string> },
	signal: AbortSignal,
	log: Logger,
	health: AttributionHealth,
): Promise<WakeAttribution[]> {
	if (watchPaths.length === 0) return [];

	const wokenAtUnix = Math.floor(wakeAt.getTime() / 1000);
	let events;
	try {
		events = await probe.eventsQuery(wokenAtUnix, windowSeconds, watchPaths, signal);
	} catch (e) {
		if (!signal.aborted) {
			log.warn('probe /events/query failed; attribution skipped', { err: errString(e) });
			health.record('file', false);
		}
		return [];
	}
	health.record('file', true);
	return buildAttributions(events, wakeAt, windowSeconds, pool, opts);
}

// fetchZfsAttributions asks the probe for ZFS maintenance activity around the
// wake and classifies it. Best-effort: pool-less drives and probe errors yield
// no zfs attributions rather than failing the wake.
async function fetchZfsAttributions(
	probe: ProbeClient,
	wakeAt: Date,
	windowSeconds: number,
	pool: string | null,
	signal: AbortSignal,
	log: Logger,
	health: AttributionHealth,
): Promise<WakeAttribution[]> {
	if (!pool) return [];
	const wokenAtUnix = Math.floor(wakeAt.getTime() / 1000);
	let activities;
	try {
		activities = await probe.zfsActivity(wokenAtUnix, windowSeconds, pool, signal);
	} catch (e) {
		if (!signal.aborted) {
			log.warn('probe /zfs/activity failed; zfs attribution skipped', { err: errString(e) });
			health.record('zfs', false);
		}
		return [];
	}
	health.record('zfs', true);
	return buildZfsAttributions(activities, wakeAt, pool);
}

// fetchTxgAttributions asks the probe for committed-dirty txg syncs around the
// wake and classifies them. Pool-scoped like ZFS maintenance: pool-less drives
// and probe errors yield no txg attributions rather than failing the wake.
async function fetchTxgAttributions(
	probe: ProbeClient,
	wakeAt: Date,
	windowSeconds: number,
	pool: string | null,
	signal: AbortSignal,
	log: Logger,
	health: AttributionHealth,
): Promise<WakeAttribution[]> {
	if (!pool) return [];
	const wokenAtUnix = Math.floor(wakeAt.getTime() / 1000);
	let samples;
	try {
		samples = await probe.zfsTxgs(wokenAtUnix, windowSeconds, pool, signal);
	} catch (e) {
		if (!signal.aborted) {
			log.warn('probe /zfs/txgs failed; txg attribution skipped', { err: errString(e) });
			health.record('txg', false);
		}
		return [];
	}
	health.record('txg', true);
	return buildTxgAttributions(samples, wakeAt, pool);
}

// fetchJournalAttributions asks the probe for host-daemon journal activity
// around the wake and classifies it. Host-wide rather than pool-scoped (journald
// has no notion of a pool), but tagged with the wake's pool for grouping. The
// journal may be unavailable in the probe container, so errors yield nothing.
async function fetchJournalAttributions(
	probe: ProbeClient,
	wakeAt: Date,
	windowSeconds: number,
	pool: string | null,
	signal: AbortSignal,
	log: Logger,
	health: AttributionHealth,
): Promise<WakeAttribution[]> {
	const wokenAtUnix = Math.floor(wakeAt.getTime() / 1000);
	let entries;
	try {
		entries = await probe.journalEntries(wokenAtUnix, windowSeconds, signal);
	} catch (e) {
		if (!signal.aborted) {
			log.warn('probe /journal/query failed; journal attribution skipped', { err: errString(e) });
			health.record('journal', false);
		}
		return [];
	}
	health.record('journal', true);
	return buildJournalAttributions(entries, wakeAt, pool);
}

function wakeStreamPayload(
	id: number,
	pool: string | null,
	wokenAt: number,
	disks: Array<{ disk_id: number; device: string; label: string | null }>,
	attrs: WakeAttribution[],
) {
	// The primary cause was already chosen across all sources by selectPrimary
	// (is_primary), so the SSE payload just surfaces it. `disks` carries every
	// drive that woke for this pool wake (#23).
	const primary = attrs.find(a => a.is_primary) ?? null;
	return {
		id,
		pool,
		woken_at: wokenAt,
		disks,
		waker_process: primary?.process_name ?? null,
		waker_pid: primary?.pid ?? null,
		container_id: primary?.container_id ?? null,
		container_name: primary?.container_name ?? null,
		attribution_source: primary?.source ?? null,
		attribution_confidence: primary?.confidence ?? null,
	};
}

// poolKeyOf keys the abandoned-pool set. Real pools key by name so every device
// in the pool is halted together; pool-less (allowlist) devices key by their own
// path so abandoning one doesn't take the others down with it.
function poolKeyOf(pool: string | null | undefined, device: string): string {
	return pool && pool.length > 0 ? pool : `dev:${device}`;
}

function readConfig(db: Database): Config {
	const raw = getConfig(db);
	return {
		pollIntervalSeconds: parseIntOr(raw.poll_interval_seconds, DEFAULTS.pollIntervalSeconds),
		pingIntervalSeconds: parseIntOr(raw.ping_interval_seconds, DEFAULTS.pingIntervalSeconds),
		attributionWindowSeconds: parseIntOr(raw.attribution_window_seconds, DEFAULTS.attributionWindowSeconds),
		attributionHighThresholdSeconds: parseIntOr(
			raw.attribution_high_threshold_seconds,
			DEFAULTS.attributionHighThresholdSeconds,
		),
		retentionDays: parseIntOr(raw.retention_days, DEFAULTS.retentionDays),
		fatraceEnabled: raw.fatrace_enabled !== 'false',
	};
}

function parseIntOr(v: string | undefined, fallback: number): number {
	if (!v) return fallback;
	const n = parseInt(v, 10);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise(resolve => {
		const t = setTimeout(resolve, ms);
		signal.addEventListener(
			'abort',
			() => {
				clearTimeout(t);
				resolve();
			},
			{ once: true },
		);
	});
}

function errString(e: unknown): string {
	if (e instanceof Error) return e.message;
	return String(e);
}
