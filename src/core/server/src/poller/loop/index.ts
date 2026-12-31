// Poll loop: runs in-process inside the Bun/Hono web server, talks to the
// spinwatch-probe over its Unix socket (or TCP), and writes disk state, wake
// events and attributions straight to SQLite. See the `src/poller/loop.ts` row
// in src/core/server/AGENTS.md.
//
// Lifecycle: start the alert schedule (independent of probe readiness — #124),
// wait for the probe, then run the tick, heartbeat and prune schedules until
// stop() clears them.

import { wakeProgress, type PendingWake } from './wakeProgress';
import type { Database } from 'bun:sqlite';
import type { EventStream } from '../../stream';
import { ProbeHttpError } from '../probe-client';
import type { ProbeClient, Drive, PoolHealth, ProbeInfo } from '../probe-client';
import { normalizePowerMode, StateTracker, type Transition } from '../state-machine';
import {
	buildCaptureAttribution,
	LIKELY_WRITER_LOOKBACK_MS,
	captureCovers,
	captureSyncs,
	isWallMs,
	poolPowerBracket,
	readTxgOutcomes,
	type CaptureAttribution,
	type PowerBracket,
	type PowerCheck,
} from '../attribution/ebpf';
import { startSampler, readSessionRetentionDays, type SamplerHandle } from '../sampler';
import { applyVdevState } from '../vdevState';
import { recordMaintenance, closeDanglingMaintenance } from '../maintenance';
import { runAlertRules } from '../alerts/engine';
import { createAttributionHealth, type AttributionHealth } from '../attribution-health';
import { matchSpec, resolveTier } from '@spinwatch/hdddb';
import {
	registerDisk,
	insertState,
	insertWake,
	finishWakeAttribution,
	joinWake,
	recentPoolWake,
	getDiskIdByDevice,
	getConfig,
	startSession,
	touchSession,
	endSession,
	pruneRetention,
	pruneIoSessions,
	reconcileOpenIoSessions,
	type WakeAttribution,
} from '../../db';
import { getWakeEvent } from '../../db/queries/events';
import { upsertConfig } from '../../db/queries/config';
import { pruneCaptureSpans } from '../../db/queries/captureSpans';
import { stampCaptureStatus } from '../../db/queries/captureCoverage';
import { stampProbeContact } from '../../db/queries/probeSensors';
import { disabledPools } from '../../db/queries/poolMonitoring';
import { poolsWithZvols } from '../../db/queries/pools';
import {
	ATTACHMENTS_PENDING,
	ATTACHMENTS_WAITING,
	readSweep,
	reconcileDatasetAttachments,
	retireAllDatasetAttachments,
	stampAttachmentFailure,
	stampAttachmentSweep,
	stampAttachmentsWaiting,
} from '../../db/queries/datasetAttachments';
import { readRegistry, reconcileScheduledTasks, retireAllScheduledTasks } from '../../db/queries/scheduledTasks';
import { pruneJobs, readJobs, upsertJobs } from '../../db/queries/middlewareJobs';
import { DEFAULTS as CONFIG_DEFAULTS, readConfig, type Config } from './config';
import { CompatTracker } from './compat';
import { PlatformCredentialSync } from './platform';
import { RemedyStatusSync } from './remedy-status';
import { ProbeLogLevelSync } from './logLevel';
import { EnhancedTracingSync } from '../../enhancedTracing';
import type { CaptureFeedStats } from '../../captureHealth';
import { errString, failureLatch, log as defaultLogger, type Logger } from '../../log';
import { mergePoolSnapshot } from './poolSnapshot';
import {
	fetchZfsAttributions,
	fetchSnapshotAttributions,
	fetchJournalAttributions,
	type SourceContext,
} from './attribution-sources';
import { classifyPlatter, fetchWakeDiskIo, kernelName, type WakeDiskIo, zeroReadWindow } from './disk-io';
import { createPlatterRecorder, type PlatterDevices } from './platter-io';
import {
	clampPlatterRetentionDays,
	latestPlatterBucket,
	PLATTER_BUCKET_SECONDS,
	prunePlatterIo,
} from '../../db/queries/platterIo';
import { POWER_POLL_SINCE_KEY, prunePowerPolls, recordPowerPoll } from '../../db/queries/powerPolls';
import { attachSmbSample, sampleSmbSessions } from './smb-sessions';
import { poolKeyOf, sleep, unixSeconds, waitForProbe, wakeStreamPayload } from './util';

// The one place that reads whether the probe's eBPF capture is running.
export const captureActive = (info: ProbeInfo): boolean => info.capture?.state === 'active';

const CAPTURE_UNAVAILABLE: CaptureAttribution = { attrs: [], status: 'unavailable', retry: false };

// The probe's 503 bodies for a first read still running: not yet, not failed.
const PROBE_NOT_READY = new Set([
	ATTACHMENTS_PENDING,
	'schedules not read yet',
	'jobs not read yet',
	'atime not read yet',
]);
export const probeNotReady = (e: unknown): boolean =>
	e instanceof ProbeHttpError && e.status === 503 && PROBE_NOT_READY.has(e.body);

// Retention is measured in days, so a finer cadence would only add churn.
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const WRITER_LOOKBACK_MS = 300_000;
// The probe counts a call still open after 10 minutes as lost, so writers settle or gap by then.
const WRITER_SETTLE_MS = 15 * 60_000;
// Allowance beyond two poll intervals for the missed tick's request timeouts.
const MISSED_POLL_SLACK_MS = 60_000;

// A wake transition collected during a tick, before grouping. `pool` is carried
// so the group can attribute once (attribution is pool-scoped) and record the
// drive as a member of that pool's wake.
type WakeMember = {
	device: string;
	pool: string | null;
	diskId: number;
	check: PowerCheck;
	replayed: boolean;
	missedPowerPoll?: true;
};

// One poll can confirm an older wake while another disk is waking now. A disk
// still asleep after the first awake check belongs to a separate event.
function wakeGroups(members: WakeMember[]) {
	const groups: { group: WakeMember[]; separate: boolean }[] = [];
	for (const pool of Map.groupBy(members, m => poolKeyOf(m.pool, m.device)).values()) {
		if (!pool.some(m => m.replayed)) {
			groups.push({ group: pool, separate: false });
			continue;
		}
		pool.sort((a, b) => (a.check.awake ?? Infinity) - (b.check.awake ?? Infinity));
		let group: WakeMember[] = [];
		for (const member of pool) {
			const first = group[0]?.check.awake;
			const separate = first !== undefined && member.check.standby !== undefined && member.check.standby >= first;
			if (separate) group = [];
			if (!group.length) groups.push({ group, separate });
			group.push(member);
		}
	}
	return groups;
}

type StandbyCheck = {
	at?: number;
	diskId: number;
	pool: string | undefined;
	missedOnce?: true;
	awaitingSerialAt?: number;
};
type DeferredReading = { drive: Drive; now: Date; resumeAt: number };
type PowerObservation = {
	raw: string;
	tier: ReturnType<typeof resolveTier>;
	at: number;
	pool: string | undefined;
	awakeSince?: number;
};
type CaptureWakeContext = {
	peerAwake: boolean;
	mixedVdevs: boolean;
	zvols: boolean;
	missingWriterHook: boolean;
	zeroReadWindow?: PowerBracket;
};
type PendingCaptureWake = CaptureWakeContext & {
	id: number;
	pool: string;
	wokenAt: number;
	bracket: PowerBracket;
	flushes?: string[];
};

export type PollerOptions = {
	db: Database;
	stream: EventStream;
	probe: ProbeClient;
	enhancedTracing?: EnhancedTracingSync;
	captureFeed?: CaptureFeedStats;
	// POLL_INTERVAL_SECONDS env override; 0/undef = use DB config.
	intervalOverrideSeconds?: number;
	// Tests only: tick this often while observations keep the configured cadence.
	tickSecondsForTest?: number;
	log?: Logger;
};

export type PollerHandle = {
	pendingWake: PendingWake;
	stop: () => Promise<void>;
	started: Promise<void>; // resolves once the probe is ready and the first tick completes
	// Opens a fresh coverage session, abandoning the one this loop was holding.
	// Called after database maintenance replaces or resets the database: the
	// cached sessionId refers to a `daemon_sessions` row that a reset has deleted
	// (the heartbeat then updates nothing, and the timeline shows a permanent
	// gap) or that an import has replaced with unrelated history (the heartbeat
	// then drags a months-old session's coverage into the present).
	renewSession: () => void;
	// The interval ticks are scheduled on, honouring POLL_INTERVAL_SECONDS.
	pollIntervalSeconds: () => number;
};

export function startPoller(opts: PollerOptions): PollerHandle {
	const { db, stream, probe } = opts;
	const log = opts.log ?? defaultLogger;

	try {
		stampCaptureStatus(db, {});
	} catch (e) {
		log.warn('failed to stamp capture status', { err: errString(e) });
	}
	const ac = new AbortController();
	const tracker = new StateTracker();
	const compat = new CompatTracker(db, probe, log, ac.signal);
	const platform = new PlatformCredentialSync(db, probe, log, ac.signal);
	const probeLogLevel = new ProbeLogLevelSync(db, probe, log, ac.signal);
	const enhancedTracing = opts.enhancedTracing ?? new EnhancedTracingSync(db, probe, log);
	const remedyStatus = new RemedyStatusSync(db, probe, log, ac.signal);
	// Consecutive-failure counters for the probe's attribution endpoints,
	// stamped to config for the attribution_failing rule (#124).
	// Bookkeeping only: a failed write must never cost the wake it was counting.
	const healthCounters = createAttributionHealth(db);
	const attributionHealth: AttributionHealth = {
		record(source, ok) {
			try {
				healthCounters.record(source, ok);
			} catch (e) {
				log.warn('attribution health write failed', { source, err: errString(e) });
			}
		},
	};
	const recordPlatter = createPlatterRecorder({ db, probe, signal: ac.signal, log });

	let pollTimer: ReturnType<typeof setTimeout> | null = null;
	let pingTimer: ReturnType<typeof setTimeout> | null = null;
	let pruneTimer: ReturnType<typeof setTimeout> | null = null;
	let alertsTimer: ReturnType<typeof setTimeout> | null = null;

	// Retried every tick, so a repeat goes to debug rather than warning per tick.
	const latch = (route: string, impact: string) =>
		failureLatch(log, { failing: `probe ${route} failed; ${impact}`, recovered: `probe ${route} answering again` });
	const infoFetch = latch('/info', 'skipping poll');
	const drivesFetch = latch('/drives', 'skipping poll');
	const poolsFetch = latch('/pools', 'pool-health alerts inactive');
	const attachmentsFetch = latch('/platform/attachments', 'dataset attachments inactive');
	const schedulesFetch = latch('/platform/schedules', 'scheduled-task naming inactive');
	const atimeFetch = latch('/zfs/atime', 'atime insight not refreshed');
	const jobsFetch = latch('/platform/jobs', 'job initiators inactive');
	let jobsSyncedAt: number | null = null;
	let jobsPrunedAt = 0;
	let stopped = false;
	let sampler: SamplerHandle | null = null;
	let capturing = false;
	let legacyWriterQuery = false;
	const standbyChecks = new Map<string, StandbyCheck>();
	const reliablePower = new Map<string, PowerObservation>();
	const pendingIdentity = new Map<string, { membershipId: number; readings: DeferredReading[] }>();
	let pendingWake: PendingWake = () => undefined;
	const pendingCaptureWakes: PendingCaptureWake[] = [];
	// Bumped by renewSession. Work that awaits while holding row ids re-checks it before writing.
	let dbGeneration = 0;
	const sameDb = (generation: number) => () => generation === dbGeneration;
	const ioQuery = latch('/io/query', 'eBPF wake evidence unavailable');
	const kstatQuery = latch('/zfs/txgs', 'eBPF TXG evidence unavailable');

	// Coverage session for this poll-loop lifetime. Opened once the probe is
	// reachable and we begin observing; the heartbeat keeps last_seen_at fresh so
	// a hard kill still bounds coverage to within one ping interval (#61).
	let sessionId: number | null = null;

	let startedResolve!: () => void;
	let startedReject!: (e: unknown) => void;
	const started = new Promise<void>((res, rej) => {
		startedResolve = res;
		startedReject = rej;
	});

	const pollIntervalSec = (): number =>
		opts.intervalOverrideSeconds && opts.intervalOverrideSeconds > 0
			? opts.intervalOverrideSeconds
			: readConfig(db).pollIntervalSeconds;
	const tickSeconds = () => opts.tickSecondsForTest ?? pollIntervalSec();

	// A tick that throws must never escape this callback: an unhandled rejection
	// takes the whole process down, and on restart every drive's first
	// observation has `from === ''`, which is not a wake — so a crash mid-wake
	// loses that wake permanently rather than retrying it.
	const schedulePoll = () => {
		if (stopped) return;
		pollTimer = setTimeout(async () => {
			try {
				await tick();
			} catch (e) {
				log.error('poll tick failed', { err: errString(e) });
			}
			schedulePoll();
		}, tickSeconds() * 1_000);
	};

	// The alert engine matches the poll interval but is independent of the poll
	// lifecycle — it runs during the startup probe wait and through probe
	// outages alike (#124).
	const scheduleAlerts = () => {
		if (stopped) return;
		alertsTimer = setTimeout(() => {
			try {
				runAlertRules(db, { stream, log, pollIntervalSeconds: pollIntervalSec() });
			} catch (e) {
				log.warn('alert rule pass failed', { err: errString(e) });
			}
			scheduleAlerts();
		}, pollIntervalSec() * 1_000);
	};

	// Re-read each beat, like schedulePoll, so a Settings change applies from the next beat without a restart.
	const schedulePing = () => {
		const stamp = () => {
			try {
				db.prepare(
					`INSERT INTO daemon_status (id, last_ping) VALUES (1, unixepoch())
					 ON CONFLICT(id) DO UPDATE SET last_ping = excluded.last_ping`,
				).run();

				// Keeping last_seen_at fresh is what bounds a gap after a hard kill,
				// where no graceful endSession runs.
				//
				// Not while the probe is in diagnostic mode: the loop is alive but
				// recording nothing, and coverage is what tells the timeline to draw a
				// gap instead of extending the last known state across a window we
				// never observed. (daemon_status above still stamps — the poll loop
				// genuinely *is* running, which is what the System page reports.)
				if (sessionId !== null && compat.recording) touchSession(db, sessionId);
			} catch (e) {
				log.warn('heartbeat write failed', { err: errString(e) });
			}
		};
		const beat = () => {
			if (stopped) return;
			stamp();
			let seconds: number = CONFIG_DEFAULTS.pingIntervalSeconds;
			try {
				seconds = readConfig(db).pingIntervalSeconds;
			} catch {
				/* DB may be closing; keep beating at the default */
			}
			pingTimer = setTimeout(beat, seconds * 1_000);
		};
		beat();
	};

	// Retention runs once on start, to catch a backlog after downtime, then
	// daily. Best-effort: a failure is logged and retried on the next pass.
	const prune = async () => {
		try {
			const { retentionDays } = readConfig(db);
			const { states, wakes, vdevStates } = pruneRetention(
				db,
				retentionDays,
				unixSeconds(new Date()),
				readSessionRetentionDays(db),
			);
			if (states > 0 || wakes > 0 || vdevStates > 0) {
				log.info('pruned expired records', {
					retention_days: retentionDays,
					disk_states: states,
					wake_events: wakes,
					vdev_state_history: vdevStates,
				});
			}
		} catch (e) {
			log.warn('retention prune failed', { err: errString(e) });
		}
		try {
			const { platterIoRetentionDays } = readConfig(db);
			const buckets = prunePlatterIo(db, platterIoRetentionDays);
			prunePowerPolls(db, unixSeconds(new Date()) - clampPlatterRetentionDays(platterIoRetentionDays) * 86_400);
			if (buckets > 0) {
				log.info('pruned expired platter_io', { retention_days: platterIoRetentionDays, platter_io: buckets });
			}
		} catch (e) {
			log.warn('platter_io prune failed', { err: errString(e) });
		}
		// Session cleanup yields between batches. Only prune coverage if the same
		// database and retention policy still apply when it finishes.
		try {
			const sessionDays = readSessionRetentionDays(db);
			const now = unixSeconds(new Date());
			const inDb = sameDb(dbGeneration);
			const current = () => !stopped && inDb() && readSessionRetentionDays(db) === sessionDays;
			const sessions = await pruneIoSessions(db, sessionDays, now, current);
			if (sessions > 0) {
				log.info('pruned expired io_sessions', { retention_days: sessionDays, io_sessions: sessions });
			}
			if (sessionDays > 0 && current()) pruneCaptureSpans(db, now - sessionDays * 86_400);
		} catch (e) {
			log.warn('io_sessions prune failed', { err: errString(e) });
		}
	};

	// Armed only after a pass ends, so passes never overlap.
	const schedulePrune = async () => {
		await prune();
		if (stopped) return;
		pruneTimer = setTimeout(schedulePrune, PRUNE_INTERVAL_MS);
	};

	// Placement facts (#130) — which monitored pools host the Docker data-root,
	// the system dataset or app configs. Stamped so the rule
	// reads a config snapshot rather than reaching for the probe itself. An
	// older probe omits the field, and the stale row is deleted rather than left
	// standing: a downgrade must not keep an alert alive on facts nothing can
	// re-confirm.
	const stampPlacement = (info: ProbeInfo) => {
		try {
			if (Array.isArray(info.placement)) {
				upsertConfig(db, { pool_placement: JSON.stringify(info.placement) });
			} else {
				db.prepare("DELETE FROM config WHERE key = 'pool_placement'").run();
			}
		} catch (e) {
			log.warn('failed to stamp placement facts', { err: errString(e) });
		}
	};

	// Dated once, so the inspection can tell history from before #414's light poll.
	// Absent again means a downgraded probe, and the next upgrade re-dates it.
	const stampPowerPoll = (info: ProbeInfo) => {
		try {
			if (info.power_poll === 'check_power_mode') {
				db.prepare('INSERT OR IGNORE INTO config (key, value) VALUES (?, unixepoch())').run(POWER_POLL_SINCE_KEY);
			} else {
				db.prepare('DELETE FROM config WHERE key = ?').run(POWER_POLL_SINCE_KEY);
			}
		} catch (e) {
			log.warn('failed to stamp power-poll method', { err: errString(e) });
		}
	};

	// A probe that structurally cannot answer — no such route, no collector —
	// retires every open row, for the same reason stampPlacement deletes its
	// stale key (#235). A probe that merely could not answer *this* tick does
	// not: retiring is how a removed share is recorded, so a middlewared
	// restart must not write one into the history of every share on the NAS.
	const syncAttachments = async () => {
		try {
			const payload = await probe.datasetAttachments(ac.signal);
			const sweep = readSweep(payload);
			const now = unixSeconds(new Date());
			reconcileDatasetAttachments(db, sweep, now);
			stampAttachmentSweep(db, { at: sweep.sweptAt ?? now, swept: sweep.swept, waiting: sweep.waiting });
			attachmentsFetch.ok();
		} catch (e) {
			if (ac.signal.aborted) return;
			if (probeNotReady(e)) return;
			const now = unixSeconds(new Date());
			try {
				if (e instanceof ProbeHttpError && e.body === ATTACHMENTS_WAITING) return stampAttachmentsWaiting(db);
				stampAttachmentFailure(db, { at: now, error: errString(e) }, e instanceof ProbeHttpError && e.status === 404);
			} catch (stampErr) {
				log.warn('failed to stamp dataset attachment status', { err: errString(stampErr) });
			}
			if (e instanceof ProbeHttpError && e.status === 404) {
				try {
					retireAllDatasetAttachments(db, now);
				} catch (retireErr) {
					log.warn('failed to retire dataset attachments', { err: errString(retireErr) });
				}
			}
			attachmentsFetch.fail(e);
		}
	};

	// Same retirement contract as syncAttachments (#236): only a 404 retires.
	const syncSchedules = async () => {
		try {
			const registry = readRegistry(await probe.scheduledTasks(ac.signal));
			if (registry) reconcileScheduledTasks(db, registry, unixSeconds(new Date()));
			schedulesFetch.ok();
		} catch (e) {
			if (ac.signal.aborted || probeNotReady(e)) return;
			if (e instanceof ProbeHttpError && e.status === 404) {
				try {
					retireAllScheduledTasks(db, unixSeconds(new Date()));
				} catch (retireErr) {
					log.warn('failed to retire scheduled tasks', { err: errString(retireErr) });
				}
			}
			schedulesFetch.fail(e);
		}
	};

	// Stamped like pool_placement (#77). Only a 404 deletes the key: a probe that
	// cannot read atime this tick has not shown that it changed.
	const syncAtime = async () => {
		try {
			const payload = (await probe.datasetAtime(ac.signal)) as { datasets?: unknown } | null;
			if (!Array.isArray(payload?.datasets)) throw new Error('malformed /zfs/atime payload');
			upsertConfig(db, { dataset_atime: JSON.stringify(payload.datasets) });
			atimeFetch.ok();
		} catch (e) {
			if (ac.signal.aborted || probeNotReady(e)) return;
			if (e instanceof ProbeHttpError && e.status === 404) {
				try {
					db.prepare("DELETE FROM config WHERE key = 'dataset_atime'").run();
				} catch (deleteErr) {
					log.warn('failed to clear dataset atime', { err: errString(deleteErr) });
				}
			}
			atimeFetch.fail(e);
		}
	};

	// Overlaps the previous read: a job's credentials and finish time arrive on
	// later records of the same job, and the upsert keeps whichever is known.
	const syncJobs = async () => {
		const now = unixSeconds(new Date());
		const since = (jobsSyncedAt ?? now - 3600) - 120;
		try {
			upsertJobs(db, readJobs(await probe.middlewareJobs(since, ac.signal)));
			if (now - jobsPrunedAt > 3600) {
				pruneJobs(db, now);
				jobsPrunedAt = now;
			}
			jobsSyncedAt = now;
			jobsFetch.ok();
		} catch (e) {
			if (ac.signal.aborted || probeNotReady(e)) return;
			jobsFetch.fail(e);
		}
	};

	// Best-effort: a probe predating GET /pools 404s here every tick.
	const stampPoolState = async (cfg: Config) => {
		try {
			const listed = await probe.pools(ac.signal);
			const status = mergePoolSnapshot(listed, getConfig(db).pool_status);
			upsertConfig(db, { pool_status: JSON.stringify(status) });

			// ZFS maintenance as spans (#210). Sampled here rather than in the
			// continuous sampler, which is gated behind continuous_attribution_enabled
			// (default off) — a six-hour scrub with no explanation is exactly what a
			// default install should not have. One /zfs/activity call per pool per
			// tick is cheap.
			await recordMaintenanceForPools(listed, cfg.pollIntervalSeconds);
			return {
				readable: listed.filter(p => p.unreadable !== true),
				effective: Object.entries(status).map(([name, { vdevs }]) => ({ name, vdevs })),
			};
		} catch (e) {
			if (!ac.signal.aborted) poolsFetch.fail(e);
			return null;
		}
	};

	// Best-effort per pool: one unreadable pool must not cost the others their
	// spans.
	const recordMaintenanceForPools = async (pools: PoolHealth[], windowSeconds: number) => {
		const nowUnix = unixSeconds(new Date());
		for (const { name: pool, unreadable } of pools) {
			try {
				const activities = await probe.zfsActivity(nowUnix, Math.max(windowSeconds, 60), pool, ac.signal);
				// Every sighting per kind, on the sample's own clock: the earliest opens a
				// span (#337), the newest extends it.
				const timesByKind = new Map<string, number[]>();
				for (const activity of activities) {
					const at = unixSeconds(new Date(activity.at));
					if (!Number.isFinite(at)) continue;
					const times = timesByKind.get(activity.kind);
					if (times) times.push(at);
					else timesByKind.set(activity.kind, [at]);
				}
				// A failed status read can hide a running operation from the sampler.
				recordMaintenance(db, pool, timesByKind, unreadable !== true);
			} catch (e) {
				if (!ac.signal.aborted) {
					log.warn('maintenance sampling failed for pool', { pool, err: errString(e) });
				}
			}
		}
	};

	const endPowerObservation = (device: string) => {
		const previous = reliablePower.get(device);
		if (!previous) return;
		reliablePower.delete(device);
		try {
			insertState(db, device, previous.raw, previous.tier, Math.floor(previous.at / 1_000));
		} catch (e) {
			log.warn('insertState failed', { device, err: errString(e) });
		}
	};
	const endPowerObservations = () => {
		pendingIdentity.clear();
		standbyChecks.clear();
		for (const device of reliablePower.keys()) endPowerObservation(device);
	};
	// One failed /info or /drives request is one missed observation, like an UNREADABLE check.
	const missPowerPoll = () => {
		for (const device of pendingIdentity.keys()) standbyChecks.delete(device);
		pendingIdentity.clear();
		for (const [device, standby] of standbyChecks) {
			if (standby.at === undefined || standby.missedOnce) standbyChecks.delete(device);
			else standbyChecks.set(device, { ...standby, missedOnce: true });
		}
		for (const device of reliablePower.keys()) endPowerObservation(device);
	};

	// Keep the drive's power profile until smartctl can read its model again (#618).
	const withStoredModel = (drive: Drive): Drive => {
		const serial = drive.serial || drive.platform_serial;
		if (drive.model || !serial) return drive;
		const stored = db.query('SELECT model FROM disks WHERE serial = ?').get(serial) as { model: string | null } | null;
		return stored?.model ? { ...drive, model: stored.model } : drive;
	};

	const pathOwner = (device: string) =>
		db
			.query<{ membershipId: number; diskId: number; joinedAt: number; serial: string | null }, [string]>(`
			SELECT pm.id AS membershipId, pm.disk_id AS diskId, pm.joined_at AS joinedAt, d.serial
			FROM pool_memberships pm JOIN disks d ON d.id = pm.disk_id
			WHERE pm.device = ? AND pm.left_at IS NULL`)
			.get(device);

	// Resolve before any registration can close another path in this snapshot.
	const awaitingIdentity = (drive: Drive, now: Date) => {
		if (drive.serial || drive.platform_serial) return false;
		const owner = pathOwner(drive.device);
		if (!owner?.serial) return false;

		const prior = pendingIdentity.get(drive.device);
		const readings = prior?.membershipId === owner.membershipId ? prior.readings : [];
		// A cold probe can report standby, one unreadable check and the first awake check before identity.
		// UNVALIDATED(#649): a slower identity refresh can still omit a member from the wake.
		if (readings.length === 3) {
			readings.shift();
			standbyChecks.delete(drive.device);
		}
		// Other drives can advance the platter cursor while this path waits for confirmation.
		const resumeAt = (latestPlatterBucket(db) ?? 0) + PLATTER_BUCKET_SECONDS;
		readings.push({ drive, now, resumeAt });
		pendingIdentity.set(drive.device, { membershipId: owner.membershipId, readings });
		return true;
	};

	const observeDrive = (drive: Drive, now: Date, devices: PlatterDevices): WakeMember | null => {
		const pending = pendingIdentity.get(drive.device);
		pendingIdentity.delete(drive.device);
		const serial = drive.serial || drive.platform_serial || null;
		const observedAt = isWallMs(drive.checked_at) ? new Date(drive.checked_at) : now;

		let registeredDiskId: number;
		try {
			registeredDiskId = registerDisk(
				db,
				{
					device: drive.device,
					pool: drive.pool ?? null,
					model: drive.model || null,
					serial,
					spec_id: matchSpec(drive.model).match,
					hdd_standby: drive.hdd_standby || null,
					adv_power_mgmt: drive.adv_power_mgmt || null,
					epc: drive.epc ? JSON.stringify(drive.epc) : undefined,
				},
				unixSeconds(observedAt),
			);
		} catch (e) {
			standbyChecks.delete(drive.device);
			reliablePower.delete(drive.device);
			log.warn('registerDisk failed', { device: drive.device, err: errString(e) });
			return null;
		}
		const owner = pathOwner(drive.device);
		if (!owner || owner.diskId !== registeredDiskId) return null;
		// The same serial can have left and returned via another path during the gap.
		const confirmed =
			pending?.membershipId === owner.membershipId && pending.readings.every(r => r.drive.pool === drive.pool);
		if (pending && !confirmed) {
			tracker.forget(drive.device);
			standbyChecks.delete(drive.device);
			reliablePower.delete(drive.device);
		}
		if (tracker.changedDisk(drive.device, registeredDiskId)) reliablePower.delete(drive.device);
		const name = kernelName(drive.device);
		if (name) {
			devices.set(name, {
				diskId: registeredDiskId,
				joinedAt: owner.joinedAt,
				resumeAt: confirmed ? pending.readings[0]?.resumeAt : undefined,
			});
		}
		if (confirmed) {
			for (const r of pending.readings) {
				observePower({ ...r.drive, model: r.drive.model || drive.model }, r.now, registeredDiskId, true);
			}
		}
		return observePower(drive, now, registeredDiskId);
	};

	const observePower = (drive: Drive, now: Date, registeredDiskId: number, deferred = false): WakeMember | null => {
		const raw = normalizePowerMode(drive.state);
		const tier = resolveTier(raw, matchSpec(drive.model));
		const checkedAt = isWallMs(drive.checked_at) ? drive.checked_at : undefined;
		const observedAt = checkedAt === undefined ? now : new Date(checkedAt);
		const previous = standbyChecks.get(drive.device);
		const standby = previous?.diskId === registeredDiskId && previous.pool === drive.pool ? previous : undefined;
		if (tier === 'sleep') {
			standbyChecks.set(drive.device, { at: checkedAt, diskId: registeredDiskId, pool: drive.pool });
		} else if (raw === 'UNREADABLE' && standby?.at !== undefined && !standby.missedOnce) {
			standbyChecks.set(drive.device, { ...standby, missedOnce: true });
		} else {
			standbyChecks.delete(drive.device);
		}
		const prior = reliablePower.get(drive.device);
		const wasReliable = prior !== undefined;
		if (checkedAt === undefined) reliablePower.delete(drive.device);
		else {
			const stayedInPool = prior !== undefined && prior.pool === drive.pool && prior.at <= checkedAt;
			const awakeSince = ['spinning', 'low_power'].includes(tier)
				? ((stayedInPool ? prior.awakeSince : undefined) ?? checkedAt)
				: undefined;
			reliablePower.set(drive.device, { raw, tier, at: checkedAt, pool: drive.pool, awakeSince });
		}
		const transition = tracker.observe(drive.device, drive.state, observedAt);
		if (!transition) {
			if (wasReliable !== (checkedAt !== undefined)) {
				try {
					insertState(db, drive.device, raw, tier, unixSeconds(observedAt), checkedAt);
				} catch (e) {
					log.warn('insertState failed', { device: drive.device, err: errString(e) });
				}
			}
			if (standby?.awaitingSerialAt === undefined) return null;
		} else if (recordTransition(transition, drive, checkedAt) === null) return null;

		// A single failed read leaves no wake timestamp (#204). Only dated checks
		// on both sides of that gap can confirm the wake, at the first awake check.
		if (!standby) return null;
		// The confirmed disk may already be asleep again. Keep the new standby
		// check above for its next wake, and finish the one already observed.
		const completed = tier === 'sleep' && !deferred && standby.awaitingSerialAt !== undefined;
		if (!completed && tier !== 'spinning' && tier !== 'low_power') return null;
		if (standby.missedOnce && checkedAt === undefined) return null;
		if (standby.at !== undefined && checkedAt !== undefined && checkedAt <= standby.at) return null;
		if (
			standby.missedOnce &&
			standby.at !== undefined &&
			checkedAt !== undefined &&
			checkedAt - standby.at > 2 * pollIntervalSec() * 1_000 + MISSED_POLL_SLACK_MS
		) {
			return null;
		}
		// Replaying several awake checks must keep the first wake until the live check confirms identity.
		const serial = drive.serial || drive.platform_serial;
		if (standby.awaitingSerialAt !== undefined) {
			if (checkedAt === undefined || checkedAt <= standby.awaitingSerialAt || (prior && checkedAt <= prior.at))
				return null;
			if (deferred) standbyChecks.set(drive.device, standby);
			if (!serial) return null;
		} else if (deferred || (standby.missedOnce && !serial)) {
			standbyChecks.set(drive.device, { ...standby, awaitingSerialAt: checkedAt });
			return null;
		}
		return {
			device: drive.device,
			pool: drive.pool ?? null,
			diskId: registeredDiskId,
			check: { standby: standby.at, awake: standby.awaitingSerialAt ?? checkedAt },
			replayed: standby.awaitingSerialAt !== undefined,
			missedPowerPoll: standby.missedOnce,
		};
	};

	// Returns the disk_id, or null if the write failed (the tick then skips this
	// drive's wake).
	const recordTransition = (transition: Transition, drive: Drive, checkedAt?: number): number | null => {
		const spec = matchSpec(drive.model);
		const tier = resolveTier(transition.to, spec);
		const at = unixSeconds(transition.at);

		let diskId: number;
		try {
			diskId = insertState(db, transition.device, transition.to, tier, at, checkedAt);
		} catch (e) {
			log.warn('insertState failed', { device: transition.device, err: errString(e) });
			return null;
		}

		log.info('state change', { device: transition.device, from: transition.from, to: transition.to, tier });
		// UNKNOWN never ends a sleep, so a spelling we do not recognise would drop wakes silently.
		if (transition.to.startsWith('UNKNOWN')) {
			log.warn('unrecognised power state', { device: transition.device, raw: drive.state, model: drive.model });
		}
		stream.emit('state', {
			disk_id: diskId,
			device: transition.device,
			raw_state: transition.to,
			tier,
			recorded_at: at,
		});
		return diskId;
	};

	const tick = async () => {
		if (stopped) return;
		const cfg = readConfig(db);

		// /info first, before /drives, and the ordering is load-bearing (#33): a
		// probe in diagnostic mode answers /info but 503s /drives. Stamping contact
		// from /drives would let probe_last_contact go stale on a probe that is
		// demonstrably up — firing probe_unreachable (wrong diagnosis) while
		// suppressing probe_incompatible (right diagnosis) via probeContactIsFresh.
		//
		// /info rather than /health since #88: /health is a bare 200 carrying no
		// compat verdict, and the tick needs the verdict. One consequence worth
		// knowing — /info is authenticated where /health is exempt, so a bad
		// PROBE_API_KEY now reads as probe_unreachable rather than stamping contact
		// off a liveness ping the loop cannot act on.
		let info: ProbeInfo;
		try {
			info = await probe.info(ac.signal);
		} catch (e) {
			if (!ac.signal.aborted) {
				infoFetch.fail(e);
				missPowerPoll();
			}
			return;
		}
		infoFetch.ok();
		legacyWriterQuery = !info.enhanced_tracing && info.capture?.txg_writers === true;
		capturing = captureActive(info);
		// A stopped collector's buffer could still answer a retry, so its wakes stay as stored.
		if (!capturing) pendingCaptureWakes.length = 0;
		try {
			stampCaptureStatus(db, info);
		} catch (e) {
			log.warn('failed to stamp capture status', { err: errString(e) });
		}

		try {
			stampProbeContact(db, unixSeconds(new Date()), info.sensor_failures);
		} catch (e) {
			log.warn('failed to stamp probe contact', { err: errString(e) });
		}
		stampPowerPoll(info);
		stampPlacement(info);

		// Before the compat gate, not after: the probe's credential route stays
		// ungated in diagnostic mode because a missing credential is *why* the
		// probe has nothing to report: disk.query is its only discovery (#241).
		await platform.reconcile(info);
		// Ungated on the probe too: diagnostic mode is when debug lines matter most.
		await probeLogLevel.reconcile(info);
		await enhancedTracing.reconcile(info, ac.signal);

		// A probe that failed preflight serves 503 on every functional endpoint.
		// Polling them anyway would log a failure per endpoint per tick and record
		// nothing; the compat state persisted here is what probe_incompatible and
		// the frontend diagnostics view read instead.
		if (!(await compat.record(info))) {
			endPowerObservations();
			return;
		}

		const disabled = disabledPools(db);
		let drives: Drive[];
		try {
			drives = await probe.drives(ac.signal, cfg.epcRecheckHours * 3600, [...disabled]);
		} catch (e) {
			if (!ac.signal.aborted) {
				drivesFetch.fail(e);
				missPowerPoll();
			}
			return;
		}
		drivesFetch.ok();

		// Date the observation before any unrelated probe reads can delay it.
		const now = new Date();

		// With no credential the platform routes can only 503, so they are not asked.
		const platformDisabled = info.platform?.state === 'disabled';

		const poolState = await stampPoolState(cfg);
		if (!platformDisabled) await syncAttachments();

		// Re-read: a pool switched off during the awaits above must not get a state
		// written after its UNMONITORED stamp. Also covers a probe ignoring exclude_pools.
		const disabledNow = disabledPools(db);
		// smartctl read that serial on another drive, so disk.query's names are out of date: this one is unknown.
		const read = new Set(drives.map(d => d.serial).filter(Boolean));
		drives = drives
			.filter(d => (!d.pool || !disabledNow.has(d.pool)) && (d.serial || !read.has(d.platform_serial ?? '')))
			.map(withStoredModel);

		// Forget devices that vanished between ticks so a re-appearance produces a
		// fresh first-observation Transition rather than firing on stale state.
		const currentDevices = new Set(drives.map(d => d.device));
		for (const device of tracker.knownDevices()) {
			if (!currentDevices.has(device)) {
				tracker.forget(device);
				standbyChecks.delete(device);
				endPowerObservation(device);
			}
		}

		for (const device of pendingIdentity.keys()) {
			if (!currentDevices.has(device)) pendingIdentity.delete(device);
		}

		const wakesCurrent = sameDb(dbGeneration);
		const devices: PlatterDevices = new Map();
		const observed = drives.filter(d => !awaitingIdentity(d, now));
		const wakeMembers = observed
			.map(drive => observeDrive(drive, now, devices))
			.filter((m): m is WakeMember => m !== null);
		// After the drives are registered: reportedPools compares their stamps with this one.
		try {
			recordPowerPoll(db, unixSeconds(now), pollIntervalSec() + PLATTER_BUCKET_SECONDS);
		} catch (e) {
			log.warn('power-poll coverage write failed', { err: errString(e) });
		}
		if (poolState) {
			try {
				// Resolve ZFS leaves after the drive snapshot reconciles device paths.
				applyVdevState(db, poolState.readable, pendingIdentity);
				poolsFetch.ok();
			} catch (e) {
				if (!ac.signal.aborted) poolsFetch.fail(e);
			}
		}
		if (pendingCaptureWakes.length > 0) await retryCaptureWakes(disabledNow);
		if (wakeMembers.length > 0) {
			const mixedPools = new Set(
				poolState?.effective
					.filter(p =>
						p.vdevs?.some(
							v =>
								v.class === 'cache' ||
								v.class === 'special' ||
								v.class === 'dedup' ||
								(v.class === 'data' && v.rotational === false),
						),
					)
					.map(p => p.name),
			);
			// The stored snapshot, so a tick whose /pools failed keeps the last answer.
			const zvolPools = poolsWithZvols(db);
			// mmap_write observes page faults only. It never supplies TXG membership.
			const missing = info.capture?.missing_hooks;
			const missingWriterHook = Array.isArray(missing) && missing.some(hook => hook !== 'mmap_write');
			await handleWakes(
				wakeMembers,
				drives,
				devices,
				now,
				cfg,
				{ mixedPools, zvolPools, missingWriterHook },
				wakesCurrent,
			);
		}

		if (wakesCurrent()) {
			pendingWake = wakeProgress(drives, now.getTime(), pendingCaptureWakes, standbyChecks, pendingIdentity);
			await recordPlatterIo(devices);
		}

		// After the wakes: naming is read-time, so a slow registry read costs only freshness.
		if (!platformDisabled) {
			await syncSchedules();
			await syncJobs();
		}
		await syncAtime();
		// Last: it only reads, and a slow middleware read costs status freshness alone.
		await remedyStatus.tick(
			info,
			unixSeconds(new Date()),
			platformDisabled,
			pollIntervalSec() + PLATTER_BUCKET_SECONDS,
		);
	};

	// After the wakes, so a backfill after downtime never delays one. Never throws.
	const recordPlatterIo = async (devices: PlatterDevices) => {
		try {
			await recordPlatter(devices, unixSeconds(new Date()), sameDb(dbGeneration));
		} catch (e) {
			log.warn('platter I/O write failed', { err: errString(e) });
		}
	};

	// A drive that wakes a tick or so behind a pool peer that is still awake joins
	// that peer's event (see followedWake): one spin-up, one cause.
	const handleWakes = async (
		members: WakeMember[],
		drives: Drive[],
		devices: PlatterDevices,
		now: Date,
		cfg: Config,
		{
			mixedPools,
			zvolPools,
			missingWriterHook,
		}: { mixedPools: Set<string>; zvolPools: Set<string>; missingWriterHook: boolean },
		current: () => boolean,
	) => {
		// Started first and never awaited here: the sample may only enrich a wake.
		const smb = sampleSmbSessions({ probe, signal: ac.signal, log });

		// Live wakes share one query. For a replay, sample the original wake
		// window so later I/O cannot be mistaken for the cause of the wake.
		const ioByTime = new Map<number, Map<string, WakeDiskIo>>();
		const sampleTime = (m: WakeMember) =>
			m.replayed && m.check.awake !== undefined ? Math.floor(m.check.awake / 1000) : unixSeconds(now);
		for (const at of new Set(members.map(sampleTime))) {
			const io = await fetchWakeDiskIo({
				probe,
				wakeAt: new Date(at * 1000),
				windowSeconds: cfg.attributionWindowSeconds,
				signal: ac.signal,
				log,
			});
			if (!current()) return;
			ioByTime.set(at, io);
		}
		const ioFor = (member: WakeMember): WakeDiskIo | null => {
			const name = kernelName(member.device);
			const owner = devices.get(name);
			const io = ioByTime.get(sampleTime(member))?.get(name);
			return owner && io && io.from >= owner.joinedAt ? io : null;
		};

		for (const { group, separate } of wakeGroups(members)) {
			if (!current()) return;
			const pool = group[0]!.pool;
			const checked = group.flatMap(m => (m.check.awake === undefined ? [] : [m.check.awake]));
			const wakeAt = checked.length > 0 ? new Date(Math.min(...checked)) : now;
			const at = unixSeconds(wakeAt);
			const diskIoMembers = group.map(m => ({ device: m.device, io: ioFor(m) }));
			// Do not join a disjoint group back onto the event just recorded.
			const leader = separate ? null : followedWake(group, drives, at, cfg);
			if (leader !== null) {
				try {
					const joined_disk_ids = joinWake(db, leader, diskIoMembers);
					const event = getWakeEvent(db, leader);
					if (event) stream.emit('wake-attribution', { ...event, joined_disk_ids });
					log.info('drive woke', { devices: group.map(m => m.device), joined: leader });
				} catch (e) {
					log.warn('joinWake failed', { devices: group.map(m => m.device), err: errString(e) });
				}
				continue;
			}
			const bracket = capturing && pool ? poolPowerBracket(group.map(m => m.check)) : null;
			let peerAwakeAt = Infinity;
			let unknownPeer = false;
			if (bracket) {
				for (const drive of drives) {
					if (drive.pool !== pool || group.some(m => m.device === drive.device)) continue;
					const observation = pendingIdentity.has(drive.device) ? undefined : reliablePower.get(drive.device);
					const awakeSince = observation?.awakeSince;
					if (awakeSince === undefined && observation?.tier !== 'sleep') unknownPeer = true;
					if (awakeSince !== undefined) peerAwakeAt = Math.min(peerAwakeAt, awakeSince);
				}
			}
			const measuredZero =
				bracket && peerAwakeAt < bracket.to ? zeroReadWindow(diskIoMembers.map(m => m.io)) : undefined;
			const captureContext: CaptureWakeContext = {
				peerAwake: unknownPeer || bracket === null || peerAwakeAt <= bracket.to,
				mixedVdevs: pool !== null && mixedPools.has(pool),
				zvols: pool !== null && zvolPools.has(pool),
				missingWriterHook,
				zeroReadWindow: measuredZero && { from: Math.max(measuredZero.from, peerAwakeAt + 1), to: measuredZero.to },
			};
			const [capture, context] = await Promise.all([
				capturing ? attributeCaptureWake(pool, bracket, captureContext, false) : CAPTURE_UNAVAILABLE,
				attributeWake(
					pool,
					wakeAt,
					cfg,
					group.flatMap(m => {
						const serial = drives.find(d => d.device === m.device)?.serial;
						return serial ? [m.device, serial] : [m.device];
					}),
				),
			]);
			const attrs = [...capture.attrs, ...context];
			if (!current()) return;

			let wokenAt: number;
			let wakeEventId: number;
			try {
				const result = insertWake(db, {
					pool,
					woken_at: at,
					disks: diskIoMembers,
					attributions: attrs,
					attributionStatus: capture.status,
				});
				wokenAt = result.wokenAt;
				wakeEventId = result.wakeEventId;
			} catch (e) {
				log.warn('insertWake failed', { devices: group.map(m => m.device), err: errString(e) });
				continue;
			}
			void attachSmbSample(db, wakeEventId, smb, log, current);
			if (capture.retry && pool && bracket) {
				pendingCaptureWakes.push({
					id: wakeEventId,
					pool,
					wokenAt,
					bracket,
					...captureContext,
					...(capture.status === 'confirmed' ? { flushes: capture.flushes } : {}),
				});
			}

			// `platter: idle` means a command woke it, not data (#229).
			log.info('drive woke', {
				devices: group.map(m => m.device),
				attributions: attrs.length,
				platter: classifyPlatter(diskIoMembers.map(m => m.io)),
			});
			stream.emit('wake', wakeStreamPayload(wakeEventId, pool, wokenAt, labelledMembers(group), attrs, capture.status));
		}
	};

	// The pool's wake this group should join, if any: a peer from a wake in the
	// last attribution window plus one tick is still awake. A mirror read wakes one
	// side and the next write the other, so attributing the second drive afresh
	// blamed whatever wrote last rather than what spun the pool up.
	// UNVALIDATED(#349): a follower lagging past this bound is attributed afresh again.
	const followedWake = (group: WakeMember[], drives: Drive[], at: number, cfg: Config): number | null => {
		const pool = group[0]!.pool;
		if (!pool) return null;
		// A delayed serial can confirm a wake that predates the latest event in this pool.
		const leader = recentPoolWake(db, pool, at - cfg.attributionWindowSeconds - pollIntervalSec(), at);
		if (!leader || group.some(m => leader.diskIds.includes(m.diskId))) return null;
		// The stored wake time has second precision. A later standby rules out that wake for a recovered member.
		const leaderSecondEnds = (leader.woken_at + 1) * 1_000;
		if (group.some(m => m.missedPowerPoll && m.check.standby !== undefined && m.check.standby >= leaderSecondEnds)) {
			return null;
		}
		const waking = new Set(group.map(m => m.device));
		const peerAwake = drives.some(
			d =>
				d.pool === pool &&
				!waking.has(d.device) &&
				!pendingIdentity.has(d.device) &&
				['spinning', 'low_power'].includes(resolveTier(d.state, matchSpec(d.model))) &&
				leader.diskIds.includes(getDiskIdByDevice(db, d.device) ?? -1),
		);
		return peerAwake ? leader.id : null;
	};

	// eBPF chooses the primary from the power bracket; these feeds are context only.
	const attributeWake = async (
		pool: string | null,
		now: Date,
		cfg: Config,
		devices: string[],
	): Promise<WakeAttribution[]> => {
		const ctx: SourceContext = {
			probe,
			wakeAt: now,
			windowSeconds: cfg.attributionWindowSeconds,
			pool,
			signal: ac.signal,
			log,
			health: attributionHealth,
		};
		const [zfsAttrs, journalAttrs, snapshotAttrs] = await Promise.all([
			fetchZfsAttributions(ctx),
			fetchJournalAttributions(ctx, devices),
			fetchSnapshotAttributions(ctx),
		]);
		return [...zfsAttrs, ...journalAttrs, ...snapshotAttrs];
	};

	const attributeCaptureWake = async (
		pool: string | null,
		bracket: PowerBracket | null,
		{ mixedVdevs, zvols, missingWriterHook, zeroReadWindow, peerAwake }: CaptureWakeContext,
		lastAttempt: boolean,
		writersFinal = false,
	): Promise<CaptureAttribution> => {
		if (!pool || !bracket) return { attrs: [], status: 'unavailable', retry: false };
		let feed;
		const writerFrom = Math.max(1, bracket.from - WRITER_LOOKBACK_MS);
		try {
			// An older probe ignores writer bounds, so it keeps the query widened for writers.
			feed = legacyWriterQuery
				? await probe.ioQuery(writerFrom, lastAttempt ? bracket.to + WRITER_LOOKBACK_MS : bracket.to, ac.signal)
				: await probe.ioQuery(Math.max(1, bracket.from - LIKELY_WRITER_LOOKBACK_MS), bracket.to, ac.signal, {
						from: writerFrom,
						to: Math.max(bracket.to, Date.now()),
					});
			if (!Array.isArray(feed.rows)) throw new Error('Missing eBPF capture rows');
		} catch (e) {
			if (!ac.signal.aborted) {
				ioQuery.fail(e);
				attributionHealth.record('capture', false);
			}
			return { attrs: [], status: 'unavailable', retry: !lastAttempt };
		}
		ioQuery.ok();
		attributionHealth.record('capture', true);

		let outcomes = null;
		let kstatError: unknown;
		const syncs = captureCovers(feed, pool, bracket) ? captureSyncs(feed, pool, bracket) : [];
		try {
			outcomes = await readTxgOutcomes(probe, pool, syncs, ac.signal);
		} catch (e) {
			kstatError = e;
		}
		if (kstatError !== undefined) {
			if (!ac.signal.aborted) {
				kstatQuery.fail(kstatError);
				attributionHealth.record('txg', false);
			}
		} else if (syncs.length > 0) {
			kstatQuery.ok();
			attributionHealth.record('txg', true);
		}
		return buildCaptureAttribution(feed, pool, bracket, outcomes, lastAttempt, mixedVdevs, {
			from: writerFrom,
			untracked: legacyWriterQuery,
			final: writersFinal,
			zvols,
			missingWriterHook,
			zeroReadWindow,
			peerAwake,
		});
	};

	// A wake with `flushes` is confirmed and waits for writers of that flush to settle.
	const retryCaptureWakes = async (disabled: Set<string>) => {
		const current = sameDb(dbGeneration);
		const waiting: PendingCaptureWake[] = [];
		for (const pending of pendingCaptureWakes.splice(0)) {
			if (!current()) return;
			if (disabled.has(pending.pool) || stopped) continue;
			try {
				const { id, pool, wokenAt, bracket, flushes } = pending;
				const final = Date.now() >= bracket.to + WRITER_SETTLE_MS;
				const result = await attributeCaptureWake(pool, bracket, pending, true, final);
				const { attrs, status } = result;
				if (stopped || !current()) continue;
				// A failed query keeps a confirmed wake waiting for its writers until they settle.
				if (status === 'unavailable') {
					if (flushes && !final) waiting.push(pending);
					continue;
				}
				if (flushes && JSON.stringify(flushes) !== JSON.stringify(result.flushes)) continue;
				const revisit = result.retry ? { ...pending, flushes: result.flushes } : null;
				if (flushes && revisit) {
					waiting.push(revisit);
					continue;
				}
				const persist = () =>
					finishWakeAttribution(db, id, wokenAt, status, attrs, flushes ? 'confirmed' : 'unavailable');
				let updated: boolean;
				try {
					updated = persist();
				} catch (e) {
					if (!(e instanceof Error) || !('code' in e) || (e.code !== 'SQLITE_BUSY' && e.code !== 'SQLITE_LOCKED'))
						throw e;
					await sleep(25, ac.signal);
					updated = !stopped && current() && persist();
				}
				if (!updated) continue;
				if (revisit) waiting.push(revisit);
				const event = getWakeEvent(db, id);
				if (event) stream.emit('wake-attribution', event);
			} catch (e) {
				log.warn('wake attribution retry failed', { wake_id: pending.id, err: errString(e) });
			}
		}
		if (current() && !stopped) pendingCaptureWakes.push(...waiting);
	};

	const labelledMembers = (group: WakeMember[]) => {
		const placeholders = group.map(() => '?').join(',');
		const rows = group.length
			? (db.prepare(`SELECT id, label FROM disks WHERE id IN (${placeholders})`).all(...group.map(m => m.diskId)) as {
					id: number;
					label: string | null;
				}[])
			: [];
		const labelById = new Map(rows.map(r => [r.id, r.label]));
		return group.map(m => ({ disk_id: m.diskId, device: m.device, label: labelById.get(m.diskId) ?? null }));
	};

	const start = async () => {
		try {
			// Alerts evaluate on their own schedule from here on, never gated on
			// probe readiness: a probe that never comes up must still raise
			// probe_unreachable, and active alerts must keep reconciling through
			// outages (#124). The first pass runs after one interval, not
			// immediately — probe_last_contact persists across restarts, so an
			// immediate pass on a normal reboot would flag staleness the first
			// successful tick is about to erase.
			scheduleAlerts();

			await waitForProbe(probe, ac.signal, log);
			if (ac.signal.aborted) return;

			// First tick runs immediately so initial state is recorded without
			// waiting a full interval.
			try {
				await tick();
			} catch (e) {
				log.error('first poll tick failed; the loop will retry', { err: errString(e) });
			}

			// Open the coverage session now that we are observing; the first-tick
			// state rows above sit inside its window.
			sessionId = startSession(db);
			startedResolve();

			// Finalize io_sessions and maintenance spans left open by an unclean
			// shutdown, before the sampler opens new ones (#84, #210). A scrub
			// running when the process died would otherwise stay open forever and
			// paint across the whole outage.
			reconcile('io_sessions', () => reconcileOpenIoSessions(db), 'finalized dangling io_sessions on restart');
			reconcile('maintenance', () => closeDanglingMaintenance(db), 'closed dangling maintenance spans on restart');

			// Continuous IO attribution runs on its own cadence beside the poll
			// loop, gated on continuous_attribution_enabled.
			sampler = startSampler({
				db,
				probe,
				signal: ac.signal,
				capturing: () => capturing,
				captureFeed: opts.captureFeed,
				log,
			});

			schedulePoll();
			schedulePing();
			void schedulePrune();
		} catch (e) {
			startedReject(e);
		}
	};

	const reconcile = (what: string, run: () => number, message: string) => {
		try {
			const count = run();
			if (count > 0) log.info(message, { count });
		} catch (e) {
			log.warn(`${what} reconcile failed`, { err: errString(e) });
		}
	};

	start();

	const stop = async () => {
		if (stopped) return;
		stopped = true;
		ac.abort();
		// Finalize live io_sessions before the DB closes (#84). The DB may already
		// be closing, so every teardown step tolerates a throw.
		if (sampler) {
			try {
				sampler.stop();
			} catch {
				/* DB may be closing */
			}
		}
		if (pollTimer) clearTimeout(pollTimer);
		if (pingTimer) clearTimeout(pingTimer);
		if (pruneTimer) clearTimeout(pruneTimer);
		if (alertsTimer) clearTimeout(alertsTimer);
		pollTimer = pingTimer = pruneTimer = alertsTimer = null;
		// Stamp a precise ended_at so coverage ends exactly here rather than at the
		// last heartbeat.
		if (sessionId !== null) {
			try {
				endSession(db, sessionId);
			} catch {
				/* DB may be closing */
			}
		}
	};

	// Deliberately does NOT endSession() the old id: after a reset that row no
	// longer exists, and after an import it belongs to restored history this
	// process never observed. Dropping the reference is the whole point.
	const renewSession = () => {
		dbGeneration++;
		sampler?.reset();
		pendingWake = () => undefined;
		pendingCaptureWakes.length = 0;
		standbyChecks.clear();
		reliablePower.clear();
		pendingIdentity.clear();
		try {
			stampCaptureStatus(db, {});
		} catch (e) {
			log.warn('failed to stamp capture status', { err: errString(e) });
		}
		if (sessionId === null) return; // loop hasn't opened one yet; it will
		try {
			sessionId = startSession(db);
		} catch (err) {
			log.warn(`could not open a new coverage session after a database change: ${err}`);
		}
	};

	return {
		stop,
		started,
		renewSession,
		pollIntervalSeconds: pollIntervalSec,
		pendingWake: session => pendingWake(session),
	};
}

export { sleep };
