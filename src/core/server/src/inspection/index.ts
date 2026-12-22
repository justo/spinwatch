import type { Database } from 'bun:sqlite';
import type {
	InspectionChange,
	InspectionCheck,
	InspectionDisk,
	InspectionFact,
	InspectionPool,
	SleepInspection,
} from '@spinwatch/shared';
import { isActorSource, remedyInPlace } from '@spinwatch/shared';
import { getConfig } from '../db';
import { readRemedyStatuses } from '../db/queries/remedyStatus';
import { ATTACHMENTS_STALE_SECONDS, readAttachmentSync } from '../db/queries/datasetAttachments';
import { loadScheduledTasks, type StoredTask } from '../db/queries/scheduledTasks';
import { monitoredPools } from '../poller/alerts/monitoredPools';
import type { AlertContext } from '../poller/alerts/types';
import { unsupportedDiskIds } from '../poller/alerts/unsupported';
import { observeStandbyLoss, sleepCount, type StandbyLossReason } from '../poller/alerts/rules/driveNeverSleeps';
import {
	dedupePlacement,
	describeDataset,
	joinRemedies,
	placementCopy,
	readPlacementFacts,
} from '../poller/alerts/rules/placementFacts';
import { captureCoverage, observedPoolIo, spanSeconds } from '../db/queries/captureSpans';
import {
	type BusyObservation,
	MIN_ACTIVITY_SHARE,
	observeBusy,
	WINDOW_SECONDS as BUSY_WINDOW,
} from '../poller/alerts/rules/poolAppData';
import {
	MIN_PEER_NAPS,
	observePeers,
	type PeerObservation,
	settingSentence,
	standbyLabel,
} from '../poller/alerts/rules/poolMemberNotSleeping';
import {
	BASELINE_WINDOW_SECONDS,
	CURRENT_WINDOW_SECONDS,
	coveredSeconds,
	MAX_CURRENT_SHARE,
	MIN_BASELINE_SHARE,
	observePoolSleep,
	type PoolSleepObservations,
	sleepShare,
} from '../poller/alerts/rules/poolStoppedSleeping';
import { probeIsRecording } from '../poller/alerts/rules/probeUnreachable';
import type { EpcTimers } from '../poller/probe-client';
import { ALWAYS_ON } from '../poller/alerts/rules/standbyDisabled';
import { programById } from '../poller/attribution/knowledge/registry';
import { causeGuidance } from '../poller/attribution/causes/guidance';
import { classifyPlatter } from '../poller/loop/disk-io';
import { annotateAttributions, type Scheduled } from '../schedules/annotate';
import { commandPools, displayName, displaySchedule } from '../schedules/match';
import { type AtimeObservations, atimeCheck, observeAtime } from './atime';
import { NOT_READ, PAUSED } from './copy';
import { POWER_POLL_SINCE_KEY } from '../db/queries/powerPolls';
import { readConfig } from '../poller/loop/config';
import { parseIntOr } from '../presence';
import { observeTimerReset, type TimerResetObservation, timerResetCheck } from './timerReset';
import { listMarkers } from '../db/queries/changeMarkers';
import { affectsDrive } from '../changes/comparison';

// The inputs listed on #220. Shipped checks render their rule's own observe step,
// so a verdict here is the rule's, including why it stayed silent.

const DAY = 86_400;
const POOL_IO_WINDOW = 12 * 3600;
const WAKE_WINDOW = 7 * DAY;
const CHANGES_WINDOW = 30 * DAY;

export type InspectionMember = {
	diskId: number;
	name: string;
	model: string | null;
	standby: string | null;
	standbyChangedAt: number | null;
	apm: string | null;
	epc: string | null;
};
type Member = InspectionMember;
type AlertRow = {
	rule: string;
	key: string;
	title: string;
	severity: string;
	pool: string | null;
	disk_id: number | null;
};

type Ctx = {
	db: Database;
	now: number;
	config: Record<string, string>;
	recording: boolean;
	alerts: AlertRow[];
	poolSleep: PoolSleepObservations;
	standby: { covered: boolean; reasons: Map<number, StandbyLossReason> };
	peers: Map<number, PeerObservation>;
	busy: BusyObservation[];
	atime: AtimeObservations;
	systemDataset: Set<string>;
	tasks: StoredTask[];
	covered24h: number;
	unsupported: Set<number>;
	timerReset: Map<number, TimerResetObservation>;
};

type PoolData = { primaries: Scheduled<PrimaryRow>[]; wakes: number };
type DiskData = { lastSleep: number | null; tier: string | null };

const pct = (share: number) => `${Math.round(share * 100)}%`;
const hours = (s: number) => (s >= DAY * 2 ? `${Math.round(s / DAY)}d` : `${Math.round(s / 3600)}h`);
function recordedSpan(seconds: number): string {
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.floor(seconds / 60);
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	if (hours === 0) return `${minutes} min`;
	return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}
const times = (n: number) => `${n} time${n === 1 ? '' : 's'}`;
const naps = (n: number) => `${n} standby period${n === 1 ? '' : 's'}`;
const ago = (now: number, t: number | null) => (t === null ? 'never observed' : `${hours(now - t)} ago`);
const since = (now: number, t: number) =>
	now - t < 3600 ? `${Math.max(1, Math.round((now - t) / 60))}m ago` : ago(now, t);

function check(c: Omit<InspectionCheck, 'facts' | 'alerts'> & { facts?: InspectionFact[] }): InspectionCheck {
	return { facts: [], alerts: [], ...c };
}

const HDD_STANDBY_SCREEN = 'Storage → Disks → Edit → HDD Standby';
const RESTART_REMEDY = `Change HDD Standby (${HDD_STANDBY_SCREEN}), or reboot, to restore it.`;

// Flagged rows lead (#533). Placement is first by rule, since nothing else matters
// until the data moves (#220); then by measured cost; the rest keep the listed order.
export function flaggedFirst(checks: InspectionCheck[]): InspectionCheck[] {
	const rank = (c: InspectionCheck) =>
		c.verdict !== 'flag' ? 3 : c.id === 'placement' ? 0 : c.cost !== undefined ? 1 : 2;
	return checks
		.map((c, i) => ({ c, i }))
		.sort((a, b) => rank(a.c) - rank(b.c) || (b.c.cost ?? 0) - (a.c.cost ?? 0) || a.i - b.i)
		.map(x => x.c);
}

export type InspectionOptions = {
	// The poller's effective interval, which honours POLL_INTERVAL_SECONDS.
	pollIntervalSeconds?: number;
};

// Open members of monitored pools, plus pool-less drives (pool ''), in page order.
export function monitoredMembers(db: Database): Map<string, Member[]> {
	const monitored = monitoredPools(db);
	const rows = db
		.prepare(`
      SELECT d.id AS disk_id, COALESCE(d.label, pm.device, 'disk ' || d.id) AS name, d.model AS model,
             pm.pool AS pool, d.hdd_standby AS hdd_standby, d.hdd_standby_changed_at AS standby_changed_at,
             d.adv_power_mgmt AS apm, d.epc AS epc
        FROM disks d
        JOIN pool_memberships pm ON pm.disk_id = d.id AND pm.left_at IS NULL
       ORDER BY pm.pool = '', pm.pool, name
    `)
		.all() as {
		disk_id: number;
		name: string;
		model: string | null;
		pool: string;
		hdd_standby: string | null;
		standby_changed_at: number | null;
		apm: string | null;
		epc: string | null;
	}[];

	const byPool = new Map<string, Member[]>();
	for (const r of rows) {
		if (r.pool !== '' && !monitored.has(r.pool)) continue;
		const m = {
			diskId: r.disk_id,
			name: r.name,
			model: r.model,
			standby: r.hdd_standby,
			standbyChangedAt: r.standby_changed_at,
			apm: r.apm,
			epc: r.epc,
		};
		const list = byPool.get(r.pool);
		if (list) list.push(m);
		else byPool.set(r.pool, [m]);
	}
	return byPool;
}

export function observeMembersTimerReset(
	db: Database,
	members: Member[],
	now: number,
	opts: InspectionOptions & { recording: boolean; config: Record<string, string> },
): Map<number, TimerResetObservation> {
	const unsupported = unsupportedDiskIds(db);
	return observeTimerReset(
		db,
		members.map(m => ({ ...m, unsupported: unsupported.has(m.diskId) })),
		now,
		{
			pollIntervalSeconds: opts.pollIntervalSeconds ?? readConfig(db).pollIntervalSeconds,
			recording: opts.recording,
			powerPollSince: parseIntOr(opts.config[POWER_POLL_SINCE_KEY], 0) || null,
		},
	);
}

export function buildSleepInspection(
	db: Database,
	now = Math.floor(Date.now() / 1000),
	opts: InspectionOptions = {},
): SleepInspection {
	const config = getConfig(db);
	const actx: AlertContext = { db, config, now };
	const monitored = monitoredPools(db);
	const standby = observeStandbyLoss(actx, true);
	const busy = observeBusy(actx, true);
	const recording = probeIsRecording(actx);
	const unsupported = unsupportedDiskIds(db);
	const byPool = monitoredMembers(db);
	const timerReset = observeMembersTimerReset(db, [...byPool.values()].flat(), now, { ...opts, recording, config });

	const ctx: Ctx = {
		db,
		now,
		config,
		recording,
		alerts: db
			.prepare('SELECT rule, key, title, severity, pool, disk_id FROM alerts WHERE cleared_at IS NULL')
			.all() as AlertRow[],
		poolSleep: observePoolSleep(actx, true),
		standby: { covered: standby.covered, reasons: new Map(standby.members.map(m => [m.diskId, m.reason])) },
		peers: new Map(observePeers(actx, true).map(o => [o.diskId, o])),
		busy: busy.identities,
		atime: observeAtime(db, config.dataset_atime, now, monitored, busy.systemDataset),
		systemDataset: busy.systemDataset,
		tasks: loadScheduledTasks(db, now).filter(t => t.retiredAt === null),
		covered24h: coveredSeconds(db, now - DAY, now),
		unsupported,
		timerReset,
	};

	const markers = listMarkers(db, now - CHANGES_WINDOW, now).filter(m => m.kind !== 'app_version_changed');
	const changesFor = (diskId: number, pool: string): InspectionChange[] =>
		markers
			.filter(m => affectsDrive(m.scope, diskId, pool || null))
			.reverse()
			.map(m => ({ marker_id: m.id, at: m.at, label: m.label }));

	const pools: InspectionPool[] = [...byPool].map(([pool, members]) => ({
		pool,
		checks: pool === '' ? [] : poolChecks(ctx, pool, members, poolData(ctx, pool)),
		disks: members.map(m => {
			const data = { lastSleep: lastSleep(db, m.diskId), tier: latestTier(db, m.diskId) };
			return {
				disk_id: m.diskId,
				name: m.name,
				model: m.model,
				tier: data.tier,
				checks: diskChecks(ctx, pool, m, members, data),
				changes: changesFor(m.diskId, pool),
			};
		}),
	}));

	return { generated_at: now, recording: ctx.recording, coverage_24h: ctx.covered24h / DAY, pools };
}

// A disk row also carries its pool's alert from the same rule, since a whole-pool
// alert (every member Always On, every member lost standby) has no disk_id.
// A rule entry may narrow by key: `pool_appdata:placement:` keeps only those keys,
// and a leading `!` drops them, since one rule raises both busy and placement alerts.
function ruleMatches(entry: string, a: AlertRow): boolean {
	const negate = entry.startsWith('!');
	const [rule, ...rest] = (negate ? entry.slice(1) : entry).split(':');
	if (a.rule !== rule) return false;
	if (rest.length === 0) return true;
	return a.key.startsWith(`${rule}:${rest.join(':')}`) !== negate;
}

function withAlerts(c: InspectionCheck, ctx: Ctx, rules: string[], pool: string, diskId?: number): InspectionCheck {
	c.alerts = ctx.alerts
		.filter(a => {
			if (!rules.some(r => ruleMatches(r, a))) return false;
			if (diskId === undefined) return a.pool === pool && a.disk_id === null;
			return a.disk_id === diskId || (pool !== '' && a.disk_id === null && a.pool === pool);
		})
		.map(a => ({ title: a.title, severity: a.severity }));
	return c;
}

function latestTier(db: Database, diskId: number): string | null {
	const row = db
		.prepare('SELECT tier FROM disk_states WHERE disk_id = ? ORDER BY recorded_at DESC LIMIT 1')
		.get(diskId) as { tier: string } | null;
	return row?.tier ?? null;
}

function lastSleep(db: Database, diskId: number): number | null {
	const row = db
		.prepare("SELECT MAX(recorded_at) AS t FROM disk_states WHERE disk_id = ? AND tier = 'sleep'")
		.get(diskId) as { t: number | null };
	return row.t;
}

type PrimaryRow = {
	identity_id: number | null;
	pool: string;
	dataset: string | null;
	process_name: string;
	raw_process_name: string | null;
	container_name: string | null;
	source: string;
	first_event_at: number;
	known_cause: string | null;
};

function poolData(ctx: Ctx, pool: string): PoolData {
	const from = ctx.now - WAKE_WINDOW;
	const primaries = ctx.db
		.prepare(`
      SELECT we.pool AS pool, wa.identity_id, wa.dataset, wa.process_name, wa.raw_process_name,
             wa.container_name, wa.source, wa.first_event_at, ai.known_cause
        FROM wake_events we
        JOIN wake_attributions wa ON wa.wake_event_id = we.id AND wa.is_primary = 1
        LEFT JOIN attribution_identities ai ON ai.id = wa.identity_id
       WHERE we.pool = ? AND we.woken_at >= ?
       ORDER BY we.woken_at, we.id
    `)
		.all(pool, from) as PrimaryRow[];
	const { n } = ctx.db
		.prepare('SELECT COUNT(*) AS n FROM wake_events WHERE pool = ? AND woken_at >= ?')
		.get(pool, from) as { n: number };
	return { primaries: annotateAttributions(ctx.db, primaries), wakes: n };
}

function poolChecks(ctx: Ctx, pool: string, members: Member[], data: PoolData): InspectionCheck[] {
	return flaggedFirst([
		poolSleepShare(ctx, pool),
		poolRestart(ctx, pool, members),
		poolBusy(ctx, pool),
		poolAwakeIo(ctx, pool),
		poolPlacement(ctx, pool),
		poolConfigured(ctx, pool, data),
		unexplainedWakes(data),
		poolInitiator(ctx, pool),
		poolKnowledge(data),
		atimeCheck(ctx.atime, pool, ctx.systemDataset),
	]);
}

function poolSleepShare(ctx: Ctx, pool: string): InspectionCheck {
	const { currentCovered, baselineCovered, covered } = ctx.poolSleep;
	const obs = ctx.poolSleep.pools.find(p => p.pool === pool);
	const current = obs?.current ?? null;
	const baseline = obs?.baseline ?? null;
	const unsupported = obs?.unsupported ?? 0;
	const noShare = unsupported > 0 ? 'unknown' : 'not enough history';
	const facts: InspectionFact[] = [
		{ label: 'Observed, last 24h', value: pct(currentCovered / CURRENT_WINDOW_SECONDS) },
		{ label: 'Observed, prior 6d', value: pct(baselineCovered / BASELINE_WINDOW_SECONDS) },
		{ label: 'Pool asleep, last 24h', value: current === null ? noShare : `≤ ${pct(current)}` },
		{ label: 'Pool asleep, prior 6d', value: baseline === null ? noShare : `≤ ${pct(baseline)}` },
	];
	let verdict: InspectionCheck['verdict'] = 'unknown';
	let summary = 'Needs a week of observation, with every member observed since before it.';
	if (!ctx.recording) summary = PAUSED;
	else if (unsupported > 0) {
		summary = `${unsupported === 1 ? 'A member is' : `${unsupported} members are`} not ATA, so SpinWatch does not read ${
			unsupported === 1 ? 'its' : 'their'
		} power state and cannot tell when the whole pool is asleep.`;
	} else if (obs?.raises) {
		verdict = 'flag';
		summary = `Slept ≤ ${pct(baseline!)} of the prior six days, ≤ ${pct(current!)} in the last 24h.`;
	} else if (!covered) {
		summary = 'SpinWatch observed under half of the last 24h or the prior 6 days; the rule waits.';
	} else if (current !== null && baseline !== null) {
		if (baseline < MIN_BASELINE_SHARE) {
			verdict = 'info';
			summary = `Did not sleep well before either (≤ ${pct(baseline)}), so there is no change to report.`;
		} else {
			verdict = 'ok';
			summary = `Still sleeping: ≤ ${pct(current)} in the last 24h against ≤ ${pct(baseline)} before (flags at ≤ ${pct(MAX_CURRENT_SHARE)}).`;
		}
	} else if (current !== null) {
		verdict = 'info';
		summary = `Asleep ≤ ${pct(current)} of the last 24h. No baseline to compare against yet.`;
	}
	return withAlerts(
		check({
			id: 'pool_sleep_share',
			input: 'Pool stopped sleeping',
			issues: [131],
			status: 'shipped',
			verdict,
			summary,
			facts,
			...(verdict === 'flag' ? { cost: baseline! - current! } : {}),
		}),
		ctx,
		['pool_stopped_sleeping'],
		pool,
	);
}

function poolRestart(ctx: Ctx, pool: string, members: Member[]): InspectionCheck {
	const lost = members.filter(m => ctx.standby.reasons.get(m.diskId) === 'lost').length;
	const all = lost > 0 && lost === members.length;
	const base = { id: 'restart', input: 'Standby lost after restart', issues: [127], status: 'shipped' as const };
	let c: InspectionCheck;
	if (!ctx.recording) c = check({ ...base, verdict: 'unknown', summary: PAUSED });
	else if (!ctx.standby.covered)
		c = check({
			...base,
			verdict: 'unknown',
			summary: 'SpinWatch observed under half of the last 3 days; the rule waits.',
		});
	else
		c = check({
			...base,
			verdict: all ? 'flag' : lost > 0 ? 'info' : 'ok',
			summary: all
				? 'Every member slept regularly until a SpinWatch restart and none has since.'
				: lost > 0
					? `${lost} of ${members.length} members affected. See the drive rows.`
					: 'No member lost standby across a restart.',
			...(all ? { remedy: { text: RESTART_REMEDY } } : {}),
		});
	return withAlerts(c, ctx, ['drive_never_sleeps'], pool);
}

function busyShare(b: BusyObservation): string {
	return b.lowerBound ? `at least ${Math.floor(b.share * 100)}%` : pct(b.share);
}

function busyFact(b: BusyObservation): InspectionFact {
	return { label: `${b.identity}${b.isContainer ? ' (container)' : ''}`, value: `${busyShare(b)} active seconds` };
}

function poolBusy(ctx: Ctx, pool: string): InspectionCheck {
	const busy = ctx.busy.filter(b => b.pool === pool).slice(0, 6);
	const top = busy.find(b => b.raises) ?? busy[0];
	const activity = spanSeconds(captureCoverage(ctx.db, pool, { from: ctx.now - BUSY_WINDOW, to: ctx.now }).activity);
	const facts = [
		...(activity > 0 ? [{ label: 'eBPF activity capture', value: `${recordedSpan(activity)} of 12 h` }] : []),
		...busy.map(busyFact),
	];
	const base = { id: 'io_busy', input: "What's keeping it busy, over time", issues: [84], status: 'shipped' as const };
	let c: InspectionCheck;
	if (!ctx.recording) c = check({ ...base, verdict: 'unknown', summary: PAUSED, facts });
	else if (ctx.systemDataset.has(pool))
		c = check({
			...base,
			verdict: top ? 'info' : 'none',
			summary: 'This pool hosts the system dataset, so the busy check stands aside until that moves.',
			facts,
		});
	else if (top?.raises)
		c = check({
			...base,
			verdict: 'flag',
			summary: `${top.identity} had observed logical file activity in ${busyShare(top)} of the last ${hours(BUSY_WINDOW)}.`,
			facts,
			cost: top.share,
			remedy: { text: `Pause this workload to check whether ${pool} sleeps, or consider moving it to an SSD pool.` },
		});
	else
		c = check({
			...base,
			verdict: top ? 'info' : 'none',
			summary: top
				? `${top.identity} was active for ${busyShare(top)} of the last ${hours(BUSY_WINDOW)}. The alert threshold is ${pct(MIN_ACTIVITY_SHARE)}.`
				: `No file activity in the last ${hours(BUSY_WINDOW)} (none recorded, or continuous attribution is off).`,
			facts,
		});
	return withAlerts(c, ctx, ['!pool_appdata:placement:'], pool);
}

function poolAwakeIo(ctx: Ctx, pool: string): InspectionCheck {
	const base = { id: 'io_awake', input: 'Named disk I/O while awake', issues: [647], status: 'shipped' as const };
	const window = { from: ctx.now - POOL_IO_WINDOW, to: ctx.now };
	const coverage = captureCoverage(ctx.db, pool, window);
	const reads = spanSeconds(coverage.reads);
	const writers = spanSeconds(coverage.writers);
	const facts = [
		{ label: 'Read-miss capture', value: `${recordedSpan(reads)} of 12 h` },
		{ label: 'Writer capture', value: `${recordedSpan(writers)} of 12 h` },
	];
	if (reads === 0 && writers === 0) {
		return check({
			...base,
			verdict: 'unknown',
			summary: 'No eBPF read-miss or writer capture for this pool in the last 12h.',
		});
	}
	const identities = observedPoolIo(ctx.db, pool, window).slice(0, 6);
	const caveat =
		writers < reads
			? ' Writers were not captured for all of it, so a writer keeping the pool awake may be missing.'
			: '';
	return check({
		...base,
		verdict: identities.length > 0 ? 'info' : 'unknown',
		summary:
			(identities.length > 0
				? 'Seconds with a named read miss or a verified writer’s flush while the pool was awake. The I/O that woke it is wake evidence, not counted here.'
				: 'No named read misses or verified writer flushes while the pool was awake in the captured time.') + caveat,
		facts: [
			...facts,
			...identities.map(({ name, isContainer, seconds }) => ({
				label: isContainer ? `${name} (container)` : name,
				value: `${seconds.toLocaleString('en-US')} s`,
			})),
		],
	});
}

function poolPlacement(ctx: Ctx, pool: string): InspectionCheck {
	const raw = ctx.config.pool_placement;
	const facts = dedupePlacement(readPlacementFacts(raw)).filter(f => f.pool === pool);
	const system = facts.some(f => f.kind === 'system_dataset');
	const factRows = facts.map(f => ({
		label: placementCopy(f.kind).noun,
		value: `${describeDataset(f)}${f.source === 'platform' ? ' · from TrueNAS' : ' · from mount table'}`,
	}));
	const base = {
		id: 'placement',
		input: 'Appdata / system dataset on the pool',
		issues: [130, 225],
		status: 'shipped' as const,
	};
	const c = !ctx.recording
		? check({ ...base, verdict: 'unknown', summary: PAUSED, facts: factRows })
		: check({
				...base,
				verdict: facts.length > 0 ? 'flag' : raw === undefined ? 'unknown' : 'ok',
				summary:
					facts.length > 0
						? system
							? 'Hosts the TrueNAS system dataset. Nothing else matters until it moves.'
							: `Hosts ${facts.map(f => placementCopy(f.kind).noun).join(' and ')}.`
						: raw === undefined
							? 'The probe has not reported placement facts.'
							: 'No system dataset, Docker data-root or apps dataset here.',
				facts: factRows,
				...(facts.length > 0
					? { remedy: { text: `Consider ${joinRemedies(facts.map(f => placementCopy(f.kind).remedy))}.` } }
					: {}),
			});
	return withAlerts(c, ctx, ['pool_appdata:placement:', 'pool_system_dataset'], pool);
}

const onPool = (pool: string, dataset: string) => dataset === pool || dataset.startsWith(`${pool}/`);

function poolConfigured(ctx: Ctx, pool: string, data: PoolData): InspectionCheck {
	const tasks = ctx.tasks.filter(
		t =>
			t.pool === pool ||
			t.datasets.some(d => onPool(pool, d)) ||
			(t.kind === 'cron' && commandPools(t.command).has(pool)),
	);
	const attachments = ctx.db
		.prepare(
			`SELECT dataset, type, names FROM dataset_attachments
        WHERE retired_at IS NULL AND (dataset = ? OR dataset LIKE ? ESCAPE '\\')
        ORDER BY dataset, type`,
		)
		.all(pool, `${pool.replace(/[\\%_]/g, '\\$&')}/%`) as { dataset: string; type: string; names: string }[];

	const named = new Map<string, number>();
	for (const a of data.primaries) {
		if (a.scheduled) named.set(a.scheduled.name, (named.get(a.scheduled.name) ?? 0) + 1);
	}
	const namedCount = [...named.values()].reduce((s, n) => s + n, 0);
	const read = attachmentsRead(ctx, pool, attachments.length);

	return check({
		id: 'configured',
		input: 'Which configured task, share or app',
		issues: [236, 235],
		status: 'shipped',
		verdict: tasks.length + attachments.length + namedCount > 0 ? 'info' : read.known ? 'none' : 'unknown',
		summary: `${tasks.length} scheduled task${tasks.length === 1 ? '' : 's'} ${read.phrase}; ${namedCount} of ${data.primaries.length} attributed wakes in 7d started when a task was due.`,
		facts: [
			...tasks.map(t => ({ label: `Task · ${displayName(t)}`, value: displaySchedule(t) })),
			...attachments.map(a => ({ label: `${a.type} · ${parseNames(a.names)}`, value: a.dataset })),
			...[...named].map(([name, n]) => ({ label: `Woke it · ${name}`, value: `${n}× in 7d` })),
			...read.facts,
		],
	});
}

// "0 attachments" is a measurement only when a sweep answered for a dataset on
// this pool (#401); otherwise the count is of whatever was stored before.
function attachmentsRead(
	ctx: Ctx,
	pool: string,
	stored: number,
): { known: boolean; phrase: string; facts: InspectionFact[] } {
	const sync = readAttachmentSync(ctx.config.attachments_sync);
	const facts: InspectionFact[] = [];
	if (sync?.failed_at != null) {
		facts.push({
			label: 'Attachments · last read failed',
			value: `${since(ctx.now, sync.failed_at)}: ${sync.error ?? 'unknown error'}`,
		});
	}
	const unread = (reason: string) => ({
		known: false,
		phrase: `on this pool; share/app attachments could not be read (${reason})${
			stored > 0 ? `, ${stored} kept from an earlier read` : ''
		}`,
		facts,
	});
	if (sync?.ok_at == null) return unread('the probe has not completed a sweep');
	if (ctx.now - sync.ok_at > ATTACHMENTS_STALE_SECONDS)
		return unread(`the probe's last successful sweep was ${since(ctx.now, sync.ok_at)}`);
	const swept = sync.swept.filter(d => onPool(pool, d)).length;
	if (swept === 0) return unread('no dataset on this pool was read');
	facts.push({ label: 'Attachments · datasets read', value: `${swept}, ${since(ctx.now, sync.ok_at)}` });
	return { known: true, phrase: `and ${stored} share/app attachment${stored === 1 ? '' : 's'} on this pool`, facts };
}

function parseNames(raw: string): string {
	try {
		const v = JSON.parse(raw);
		return Array.isArray(v) ? v.join(', ') : String(v);
	} catch {
		return raw;
	}
}

function unexplainedWakes(data: PoolData): InspectionCheck {
	const none = data.wakes - data.primaries.length;
	return check({
		id: 'unexplained',
		input: 'Recurring unexplained wakes',
		issues: [76],
		status: 'not_planned',
		verdict: data.wakes === 0 ? 'none' : 'info',
		summary:
			data.wakes === 0
				? 'No wakes in 7d.'
				: `SpinWatch identified the cause of ${data.primaries.length} of ${data.wakes} wakes in the last 7 days.`,
		facts: [
			{ label: 'Wakes, 7d', value: String(data.wakes) },
			{ label: 'No attribution', value: String(none) },
			{ label: 'Attributed', value: String(data.primaries.length) },
		],
	});
}

function poolInitiator(ctx: Ctx, pool: string): InspectionCheck {
	const rows = ctx.db
		.prepare(
			`SELECT kind, initiator_type, COUNT(*) AS n FROM middleware_jobs
        WHERE pool = ? AND started_at >= ? GROUP BY kind, initiator_type ORDER BY n DESC`,
		)
		.all(pool, ctx.now - WAKE_WINDOW) as { kind: string; initiator_type: string | null; n: number }[];
	const byCaller = rows.filter(r => r.initiator_type !== null).reduce((s, r) => s + r.n, 0);
	const total = rows.reduce((s, r) => s + r.n, 0);
	return check({
		id: 'initiator',
		input: 'Who started a task: schedule, user or API',
		issues: [237],
		status: 'shipped',
		verdict: total === 0 ? 'none' : 'info',
		summary:
			total === 0
				? 'No middleware jobs on this pool in 7d (with a read-only key only replication and cloud sync are visible).'
				: `${total} job${total === 1 ? '' : 's'} in 7d; ${byCaller} started by a caller rather than the schedule.`,
		facts: rows.map(r => ({ label: `${r.kind} · ${r.initiator_type ?? 'schedule'}`, value: `${r.n}×` })),
	});
}

function poolKnowledge(data: PoolData): InspectionCheck {
	const causes = new Map<string, { n: number; label: string | null; source: string }>();
	for (const p of data.primaries) {
		const key = p.container_name || p.process_name;
		const cur = causes.get(key);
		if (cur) cur.n++;
		else
			causes.set(key, {
				n: 1,
				label: p.known_cause
					? (programById(p.known_cause)?.label ?? p.known_cause)
					: isActorSource(p.source)
						? null
						: (causeGuidance(p.source, p.process_name)?.label ?? null),
				source: p.source,
			});
	}
	const ranked = [...causes].sort((a, b) => b[1].n - a[1].n);
	const explained = ranked.filter(([, c]) => c.label !== null).length;
	return check({
		id: 'knowledge',
		input: 'What a program is, and per-cause guidance',
		issues: [78, 180, 182],
		status: 'shipped',
		verdict: ranked.length === 0 ? 'none' : 'info',
		summary:
			ranked.length === 0
				? 'No attributed wakes in 7d.'
				: `${explained} of ${ranked.length} waking causes carry guidance from the knowledge base.`,
		facts: ranked.slice(0, 8).map(([name, c]) => ({
			label: `${name}${isActorSource(c.source) ? '' : ` (${c.source})`}`,
			value: `${c.n}× · ${c.label ?? 'no guidance'}`,
		})),
	});
}

function diskChecks(ctx: Ctx, pool: string, m: Member, members: Member[], data: DiskData): InspectionCheck[] {
	const timerReset = withAlerts(
		timerResetCheck(ctx.timerReset.get(m.diskId)!, ctx.now),
		ctx,
		['timer_reset'],
		pool,
		m.diskId,
	);
	if (
		timerReset.verdict === 'flag' &&
		ctx.config.system_changes_enabled !== 'false' &&
		!remedyInPlace(readRemedyStatuses(ctx.db).get('truenas-spindown')?.view)
	)
		timerReset.remedy = {
			text: 'TrueNAS temperature and SMART polling can reset the timer. A fix may help:',
			to: '/changes',
			link: 'System Patches',
		};
	return flaggedFirst([
		diskSleep(ctx, m, data),
		diskRestart(ctx, pool, m, data),
		diskPeers(ctx, pool, m, members),
		diskAlwaysOn(ctx, pool, m, members),
		timerReset,
		diskPlatter(ctx, m),
		powerConfig(m),
	]);
}

const CONFIGURED = 'Configured in TrueNAS';
const REPORTED = 'Reported by the drive';
const NOT_EXPOSED = 'not exposed';
const EPC_GAVE_UP = 'EPC read gave up after repeated failures; restart the probe to retry';
const EPC_STATES = [
	['idle_a', 'Idle A'],
	['idle_b', 'Idle B'],
	['idle_c', 'Idle C'],
	['standby_y', 'Standby Y'],
	['standby_z', 'Standby Z'],
] as const;

// States both columns and concludes nothing (#20). A zero or disabled EPC timer
// reads "not exposed": a drive can keep its standby timer outside EPC (#226).
function powerConfig(m: Member): InspectionCheck {
	return check({
		id: 'power_config',
		input: 'Power configuration as reported',
		issues: [20],
		status: 'shipped',
		verdict: 'info',
		summary: 'Both sources side by side, with no verdict. A drive can sleep on a timer it does not expose here.',
		facts: [
			{ group: CONFIGURED, label: 'HDD Standby', value: m.standby === null ? 'not reported' : standbyLabel(m.standby) },
			{ group: CONFIGURED, label: 'APM', value: m.apm === null ? 'not reported' : apmLabel(m.apm) },
			...epcFacts(m.epc),
		],
	});
}

function apmLabel(value: string): string {
	if (value === 'DISABLED') return 'Disabled';
	return /^\d+$/.test(value) ? `Level ${value}` : value;
}

function epcFacts(raw: string | null): InspectionFact[] {
	const fact = (label: string, value: string) => ({ group: REPORTED, label, value });
	if (raw === null) return [fact('EPC timers', 'not read yet; read while the drive is active')];
	const timers = JSON.parse(raw) as EpcTimers;
	const gaveUp = timers.status === 'retired' ? [fact('EPC read', EPC_GAVE_UP)] : [];
	if (timers.supported === undefined && gaveUp.length > 0) return gaveUp;
	if (!timers.supported) return [fact('EPC timers', NOT_EXPOSED)];
	const rows = EPC_STATES.flatMap(([key, label]) => {
		const t = timers[key];
		if (!t) return [];
		return [fact(label, t.enabled && t.ms > 0 ? duration(t.ms) : NOT_EXPOSED)];
	});
	return [...gaveUp, ...(rows.length > 0 ? rows : [fact('EPC timers', NOT_EXPOSED)])];
}

function duration(ms: number): string {
	return ms % 60_000 === 0 ? `${ms / 60_000} min` : `${ms / 1000} s`;
}

// No rule backs this row, so it reports and never flags.
function diskSleep(ctx: Ctx, m: Member, data: DiskData): InspectionCheck {
	const share = sleepShare(ctx.db, m.diskId, ctx.now - DAY, ctx.now, ctx.covered24h);
	const count = sleepCount(ctx.db, m.diskId, ctx.now - WAKE_WINDOW, ctx.now + 1);
	return check({
		id: 'sleep',
		input: 'Standby share (state history)',
		issues: [220],
		status: 'shipped',
		verdict: share === null || data.tier === 'unreadable' || data.tier === 'unsupported' ? 'unknown' : 'info',
		summary:
			data.tier === 'unsupported'
				? NOT_READ
				: data.tier === 'unreadable'
					? `Its power state is unreadable right now; ${naps(count)} in 7d.`
					: share === null
						? `Not observed for a full 24h yet; ${naps(count)} so far.`
						: data.lastSleep === null
							? 'Never observed in standby.'
							: `In standby ${pct(share)} of the last 24h; ${naps(count)} in 7d.`,
		facts: [
			{ label: 'Standby, last 24h', value: share === null || data.tier === 'unsupported' ? 'unknown' : pct(share) },
			{ label: 'Standby periods, 7d', value: String(count) },
			{ label: 'Last asleep', value: ago(ctx.now, data.lastSleep) },
		],
	});
}

const RESTART_COPY: Record<StandbyLossReason, { verdict: InspectionCheck['verdict']; summary: string }> = {
	lost: {
		verdict: 'flag',
		summary: 'Slept regularly until a SpinWatch restart and not since. The standby timer was likely dropped.',
	},
	asleep_now: { verdict: 'ok', summary: 'Asleep now.' },
	no_restart_since_sleep: { verdict: 'ok', summary: 'No SpinWatch restart since it last slept.' },
	never_slept: { verdict: 'info', summary: 'Never observed asleep, so a restart cannot be blamed.' },
	unreadable: { verdict: 'unknown', summary: 'Its power state is unreadable right now.' },
	unsupported: { verdict: 'unknown', summary: NOT_READ },
	no_state: { verdict: 'unknown', summary: 'No power-state readings yet.' },
	restart_too_recent: {
		verdict: 'unknown',
		summary: 'Has not slept since a SpinWatch restart under 24h ago, which is too soon to judge.',
	},
	few_sleeps_before_restart: {
		verdict: 'info',
		summary: 'Rarely slept before the last restart either.',
	},
};

function diskRestart(ctx: Ctx, pool: string, m: Member, data: DiskData): InspectionCheck {
	const reason = ctx.standby.reasons.get(m.diskId) ?? 'no_state';
	const restarts = ctx.db
		.prepare('SELECT COUNT(*) AS n FROM daemon_sessions WHERE started_at > ?')
		.get(data.lastSleep ?? 0) as { n: number };
	const facts = [
		{ label: 'Last asleep', value: ago(ctx.now, data.lastSleep) },
		{ label: 'SpinWatch starts since', value: String(restarts.n) },
	];
	const base = { id: 'restart', input: 'Standby lost after restart', issues: [127], status: 'shipped' as const };
	let c: InspectionCheck;
	if (!ctx.recording) c = check({ ...base, verdict: 'unknown', summary: PAUSED, facts });
	else if (reason === 'lost' && !ctx.standby.covered)
		c = check({
			...base,
			verdict: 'unknown',
			summary: 'Looks like standby was lost at a restart, but SpinWatch observed under half of the last 3 days.',
			facts,
		});
	else
		c = check({
			...base,
			...RESTART_COPY[reason],
			facts,
			...(reason === 'lost' ? { remedy: { text: RESTART_REMEDY } } : {}),
		});
	return withAlerts(c, ctx, ['drive_never_sleeps'], pool, m.diskId);
}

function diskPeers(ctx: Ctx, pool: string, m: Member, members: Member[]): InspectionCheck {
	const base = {
		id: 'peers',
		input: 'Standby vs. other pool members',
		issues: [291],
		status: 'shipped' as const,
	};
	const o = ctx.peers.get(m.diskId);
	if (pool === '' || members.length < 2 || !o)
		return check({ ...base, verdict: 'none', summary: 'No other pool members to compare against.' });
	const window = hours(ctx.now - o.from);
	const best = Math.max(0, ...o.peers.map(p => p.naps));
	const facts = [
		{ label: 'This drive', value: naps(o.ownNaps) },
		...o.peers.map(p => ({ label: p.name, value: naps(p.naps) })),
	];
	const copy: Record<PeerObservation['outcome'], { verdict: InspectionCheck['verdict']; summary: string }> = {
		raises: {
			verdict: 'flag',
			summary: `No standby in ${window} while another pool member entered standby ${times(best)}.`,
		},
		not_recording: { verdict: 'unknown', summary: PAUSED },
		unsupported: { verdict: 'unknown', summary: NOT_READ },
		too_soon: { verdict: 'unknown', summary: `Only ${window} in the pool, which is too soon to compare.` },
		under_observed: { verdict: 'unknown', summary: `SpinWatch observed under half of the last ${window}.` },
		slept: {
			verdict: 'ok',
			summary:
				o.ownNaps > 0 ? `Entered standby ${times(o.ownNaps)} in ${window}.` : `In standby through the last ${window}.`,
		},
		unobserved: { verdict: 'unknown', summary: `Never read as awake or asleep in the last ${window}.` },
		standby_lost: { verdict: 'info', summary: 'No standby, but the restart row above explains it.' },
		always_on: { verdict: 'info', summary: 'No standby, but HDD Standby is Always On. See that row.' },
		peers_did_not_sleep: {
			verdict: 'info',
			summary: `No standby in ${window}, but no other pool member entered standby ${MIN_PEER_NAPS}+ times either.`,
		},
	};
	const remedy =
		o.outcome === 'raises'
			? {
					remedy: {
						text: `${settingSentence(
							m.standby,
							members.filter(p => p.diskId !== m.diskId).map(p => p.standby),
						)} The setting is at ${HDD_STANDBY_SCREEN}.`,
					},
				}
			: {};
	return withAlerts(
		check({ ...base, ...copy[o.outcome], facts, ...remedy }),
		ctx,
		['pool_member_not_sleeping'],
		pool,
		m.diskId,
	);
}

function diskAlwaysOn(ctx: Ctx, pool: string, m: Member, members: Member[]): InspectionCheck {
	const mates = members
		.filter(p => p.diskId !== m.diskId && p.standby !== null && !ctx.unsupported.has(p.diskId))
		.map(p => standbyLabel(p.standby!));
	const unsupported = ctx.unsupported.has(m.diskId);
	const facts = [
		{ label: 'HDD Standby', value: m.standby === null ? 'not reported' : standbyLabel(m.standby) },
		...(mates.length > 0 ? [{ label: 'Pool-mates', value: [...new Set(mates)].join(', ') }] : []),
	];
	return withAlerts(
		check({
			id: 'always_on',
			input: 'HDD Standby set to Always On',
			issues: [226],
			status: 'shipped',
			verdict: unsupported ? 'none' : m.standby === null ? 'unknown' : m.standby === ALWAYS_ON ? 'flag' : 'ok',
			summary: unsupported
				? `${NOT_READ} HDD Standby is not checked for it.`
				: m.standby === null
					? 'TrueNAS has not reported this drive’s HDD Standby yet.'
					: m.standby === ALWAYS_ON
						? 'TrueNAS is told never to spin this drive down.'
						: `Configured to spin down after ${standbyLabel(m.standby)} of quiet. Whether the drive honours it is not readable.`,
			facts,
			...(!unsupported && m.standby === ALWAYS_ON
				? { remedy: { text: `Set a standby time on the drive to let it sleep (${HDD_STANDBY_SCREEN}).` } }
				: {}),
		}),
		ctx,
		['standby_disabled'],
		pool,
		m.diskId,
	);
}

// A wake whose platter did no work was a command, not data (#229, confirmed).
// Counts only, until the command behind each is named (#530).
function diskPlatter(ctx: Ctx, m: Member): InspectionCheck {
	const rows = ctx.db
		.prepare(`
      SELECT wed.io_sampled, wed.io_reset, wed.io_reads, wed.io_writes, wed.io_sectors_read, wed.io_sectors_written
        FROM wake_event_disks wed
        JOIN wake_events we ON we.id = wed.wake_event_id
       WHERE wed.disk_id = ? AND we.woken_at >= ?
    `)
		.all(m.diskId, ctx.now - WAKE_WINDOW) as {
		io_sampled: number;
		io_reset: number;
		io_reads: number | null;
		io_writes: number | null;
		io_sectors_read: number | null;
		io_sectors_written: number | null;
	}[];
	let idle = 0;
	let busy = 0;
	for (const r of rows) {
		const verdict = r.io_sampled
			? classifyPlatter([
					{
						reads: r.io_reads ?? 0,
						writes: r.io_writes ?? 0,
						sectors_read: r.io_sectors_read ?? 0,
						sectors_written: r.io_sectors_written ?? 0,
						io_ticks: 0,
						reset: r.io_reset === 1,
						from: 0,
						to: 0,
					},
				])
			: 'unknown';
		if (verdict === 'idle') idle++;
		else if (verdict !== 'unknown') busy++;
	}
	return check({
		id: 'temp_poll',
		input: 'Wakes that moved no data',
		issues: [530],
		status: 'not_built',
		verdict: rows.length === 0 ? 'none' : 'info',
		summary:
			rows.length === 0
				? 'No wakes in 7d.'
				: `${idle} of ${rows.length} wakes in 7d moved no data on the platter: a command, not a file access. Which command is not named yet.`,
		facts: [
			{ label: 'Wakes, 7d', value: String(rows.length) },
			{ label: 'Platter idle', value: String(idle) },
			{ label: 'Platter did IO', value: String(busy) },
			{ label: 'Not measured', value: String(rows.length - idle - busy) },
		],
	});
}
