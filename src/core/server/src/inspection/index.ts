import type { Database } from 'bun:sqlite';
import type {
	InspectionCheck,
	InspectionDisk,
	InspectionFact,
	InspectionPool,
	SleepInspection,
} from '@spinwatch/shared';
import { getConfig } from '../db';
import { loadScheduledTasks } from '../db/queries/scheduledTasks';
import { probeIsRecordingAt } from '../presence';
import { monitoredPools } from '../poller/alerts/monitoredPools';
import { sleepCount, standbyLost } from '../poller/alerts/rules/driveNeverSleeps';
import {
	dedupePlacement,
	describeDataset,
	placementCopy,
	readPlacementFacts,
} from '../poller/alerts/rules/placementFacts';
import { busyIdentities, MIN_BUSY_SHARE, WINDOW_SECONDS as BUSY_WINDOW } from '../poller/alerts/rules/poolAppData';
import {
	MIN_OBSERVED_SECONDS,
	MIN_PEER_NAPS,
	PEER_WINDOW_SECONDS,
	standbyLabel,
	stayedAwake,
} from '../poller/alerts/rules/poolMemberNotSleeping';
import {
	BASELINE_WINDOW_SECONDS,
	CURRENT_WINDOW_SECONDS,
	coveredSeconds,
	MAX_CURRENT_SHARE,
	MIN_BASELINE_SHARE,
	MIN_COVERAGE_SHARE,
	sleepShare,
} from '../poller/alerts/rules/poolStoppedSleeping';
import { ALWAYS_ON } from '../poller/alerts/rules/standbyDisabled';
import { programById } from '../poller/attribution/knowledge/registry';
import { annotateAttributions } from '../schedules/annotate';
import { displayName, displaySchedule } from '../schedules/match';

// The inputs listed on #220, in that table's order. Checks reuse their alert rule's
// helpers and thresholds so the two cannot disagree, and report what a silent rule saw.

const DAY = 86_400;
const WAKE_WINDOW = 7 * DAY;

type Member = { diskId: number; name: string; model: string | null; joinedAt: number; standby: string | null };
type AlertRow = { rule: string; title: string; severity: string; pool: string | null; disk_id: number | null };

const pct = (share: number) => `${Math.round(share * 100)}%`;
const hours = (s: number) => (s >= DAY * 2 ? `${Math.round(s / DAY)}d` : `${Math.round(s / 3600)}h`);

function check(c: Omit<InspectionCheck, 'facts' | 'alerts'> & { facts?: InspectionFact[] }): InspectionCheck {
	return { facts: [], alerts: [], ...c };
}

function ago(now: number, t: number | null): string {
	if (t === null) return 'never observed';
	return `${hours(now - t)} ago`;
}

export function buildSleepInspection(db: Database, now = Math.floor(Date.now() / 1000)): SleepInspection {
	const config = getConfig(db);
	const recording = probeIsRecordingAt(config, now);
	const monitored = monitoredPools(db);
	const alerts = db
		.prepare('SELECT rule, title, severity, pool, disk_id FROM alerts WHERE cleared_at IS NULL')
		.all() as AlertRow[];

	const rows = db
		.prepare(`
      SELECT d.id AS disk_id, COALESCE(d.label, pm.device, 'disk ' || d.id) AS name, d.model AS model,
             pm.pool AS pool, pm.joined_at AS joined_at, d.hdd_standby AS hdd_standby
        FROM disks d
        JOIN pool_memberships pm ON pm.disk_id = d.id AND pm.left_at IS NULL
       ORDER BY pm.pool = '', pm.pool, name
    `)
		.all() as {
		disk_id: number;
		name: string;
		model: string | null;
		pool: string;
		joined_at: number;
		hdd_standby: string | null;
	}[];

	const byPool = new Map<string, Member[]>();
	for (const r of rows) {
		if (r.pool !== '' && !monitored.has(r.pool)) continue;
		const m = { diskId: r.disk_id, name: r.name, model: r.model, joinedAt: r.joined_at, standby: r.hdd_standby };
		const list = byPool.get(r.pool);
		if (list) list.push(m);
		else byPool.set(r.pool, [m]);
	}

	const ctx = { db, now, config, alerts, busy: busyIdentities(db, now - BUSY_WINDOW, now) };
	const pools: InspectionPool[] = [...byPool].map(([pool, members]) => ({
		pool,
		checks: pool === '' ? [] : poolChecks(ctx, pool, members),
		disks: members.map(m => ({
			disk_id: m.diskId,
			name: m.name,
			model: m.model,
			tier: latestTier(db, m.diskId),
			checks: diskChecks(ctx, pool, m, members),
		})),
	}));

	return {
		generated_at: now,
		recording,
		coverage_24h: coveredSeconds(db, now - DAY, now) / DAY,
		pools,
	};
}

type Ctx = {
	db: Database;
	now: number;
	config: Record<string, string>;
	alerts: AlertRow[];
	busy: ReturnType<typeof busyIdentities>;
};

function withAlerts(c: InspectionCheck, ctx: Ctx, rules: string[], pool: string, diskId?: number): InspectionCheck {
	c.alerts = ctx.alerts
		.filter(
			a =>
				rules.includes(a.rule) && (diskId === undefined ? a.pool === pool && a.disk_id === null : a.disk_id === diskId),
		)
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

function poolChecks(ctx: Ctx, pool: string, members: Member[]): InspectionCheck[] {
	return [
		poolSleepShare(ctx, pool, members),
		poolRestart(ctx, pool, members),
		poolBusy(ctx, pool),
		poolPlacement(ctx, pool),
		poolConfigured(ctx, pool),
		unexplainedWakes(ctx, pool),
		poolInitiator(ctx, pool),
		poolKnowledge(ctx, pool),
		check({
			id: 'atime',
			input: 'atime, snapshot tasks',
			issues: [77],
			status: 'not_built',
			verdict: 'none',
			summary: 'atime is not read yet. Snapshot tasks are covered by the configured-task row above.',
		}),
	];
}

function poolSleepShare(ctx: Ctx, pool: string, members: Member[]): InspectionCheck {
	const currentFrom = ctx.now - CURRENT_WINDOW_SECONDS;
	const baselineFrom = currentFrom - BASELINE_WINDOW_SECONDS;
	const currentCovered = coveredSeconds(ctx.db, currentFrom, ctx.now);
	const baselineCovered = coveredSeconds(ctx.db, baselineFrom, currentFrom);
	const current = minShare(ctx.db, members, currentFrom, ctx.now, currentCovered);
	const baseline = minShare(ctx.db, members, baselineFrom, currentFrom, baselineCovered);
	const facts: InspectionFact[] = [
		{ label: 'Observed, last 24h', value: pct(currentCovered / CURRENT_WINDOW_SECONDS) },
		{ label: 'Observed, prior 6d', value: pct(baselineCovered / BASELINE_WINDOW_SECONDS) },
		{ label: 'Pool asleep, last 24h', value: current === null ? 'not enough history' : `≤ ${pct(current)}` },
		{ label: 'Pool asleep, prior 6d', value: baseline === null ? 'not enough history' : `≤ ${pct(baseline)}` },
	];
	const enough =
		currentCovered >= MIN_COVERAGE_SHARE * CURRENT_WINDOW_SECONDS &&
		baselineCovered >= MIN_COVERAGE_SHARE * BASELINE_WINDOW_SECONDS &&
		current !== null &&
		baseline !== null;
	let verdict: InspectionCheck['verdict'] = 'unknown';
	let summary = 'Needs a week of observation with a member history reaching before it.';
	if (enough) {
		if (baseline >= MIN_BASELINE_SHARE && current <= MAX_CURRENT_SHARE) {
			verdict = 'flag';
			summary = `Slept ≤ ${pct(baseline)} of the prior six days, ≤ ${pct(current)} in the last 24h.`;
		} else if (baseline < MIN_BASELINE_SHARE) {
			verdict = 'info';
			summary = `Did not sleep well before either (≤ ${pct(baseline)}), so there is no change to report.`;
		} else {
			verdict = 'ok';
			summary = `Still sleeping: ≤ ${pct(current)} in the last 24h against ≤ ${pct(baseline)} before.`;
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
		}),
		ctx,
		['pool_stopped_sleeping'],
		pool,
	);
}

// The pool sleeps only while every member does, so the minimum member share bounds it.
function minShare(db: Database, members: Member[], from: number, to: number, covered: number): number | null {
	let min = Number.POSITIVE_INFINITY;
	for (const m of members) {
		const s = sleepShare(db, m.diskId, from, to, covered);
		if (s === null) return null;
		min = Math.min(min, s);
	}
	return members.length > 0 ? min : null;
}

function poolRestart(ctx: Ctx, pool: string, members: Member[]): InspectionCheck {
	const lost = members.filter(m => standbyLost(ctx.db, m.diskId, ctx.now));
	const all = lost.length > 0 && lost.length === members.length;
	return withAlerts(
		check({
			id: 'restart',
			input: 'Stopped sleeping after restart',
			issues: [127],
			status: 'shipped',
			verdict: all ? 'flag' : lost.length > 0 ? 'info' : 'ok',
			summary: all
				? 'Every member slept regularly until a SpinWatch restart and none has since.'
				: lost.length > 0
					? `${lost.length} of ${members.length} members affected — see the drive rows.`
					: 'No member lost standby across a restart.',
		}),
		ctx,
		['drive_never_sleeps'],
		pool,
	);
}

function poolBusy(ctx: Ctx, pool: string): InspectionCheck {
	const busy = ctx.busy
		.filter(b => b.pool === pool)
		.sort((a, b) => b.seconds - a.seconds)
		.slice(0, 6);
	const top = busy[0];
	const facts = busy.map(b => ({
		label: `${b.identity}${b.isContainer ? ' (container)' : ''}`,
		value: `${pct(b.seconds / BUSY_WINDOW)} of ${hours(BUSY_WINDOW)}`,
	}));
	const flagged = top && top.seconds / BUSY_WINDOW >= MIN_BUSY_SHARE;
	return withAlerts(
		check({
			id: 'io_busy',
			input: "What's keeping it busy, over time",
			issues: [84],
			status: 'shipped',
			verdict: flagged ? 'flag' : top ? 'info' : 'none',
			summary: flagged
				? `${top.identity} had IO ${pct(top.seconds / BUSY_WINDOW)} of the last ${hours(BUSY_WINDOW)} — the pool cannot sleep while it does.`
				: top
					? `Busiest identity was ${top.identity} at ${pct(top.seconds / BUSY_WINDOW)}; the bar is ${pct(MIN_BUSY_SHARE)}.`
					: `No IO sessions in the last ${hours(BUSY_WINDOW)} (none recorded, or continuous attribution is off).`,
			facts,
		}),
		ctx,
		['pool_appdata'],
		pool,
	);
}

function poolPlacement(ctx: Ctx, pool: string): InspectionCheck {
	const raw = ctx.config.pool_placement;
	const facts = dedupePlacement(readPlacementFacts(raw)).filter(f => f.pool === pool);
	const system = facts.some(f => f.kind === 'system_dataset');
	return withAlerts(
		check({
			id: 'placement',
			input: 'Appdata / system dataset on the pool',
			issues: [130, 225],
			status: 'shipped',
			verdict: facts.length > 0 ? 'flag' : raw === undefined ? 'unknown' : 'ok',
			summary:
				facts.length > 0
					? system
						? 'Hosts the TrueNAS system dataset — nothing else matters until it moves.'
						: `Hosts ${facts.map(f => placementCopy(f.kind).noun).join(' and ')}.`
					: raw === undefined
						? 'The probe has not reported placement facts.'
						: 'No system dataset, Docker data-root or apps dataset here.',
			facts: facts.map(f => ({
				label: placementCopy(f.kind).noun,
				value: `${describeDataset(f)}${f.source === 'platform' ? ' · from TrueNAS' : ' · from mount table'}`,
			})),
		}),
		ctx,
		['pool_appdata', 'pool_system_dataset'],
		pool,
	);
}

const onPool = (pool: string, dataset: string) => dataset === pool || dataset.startsWith(`${pool}/`);

function poolConfigured(ctx: Ctx, pool: string): InspectionCheck {
	const tasks = loadScheduledTasks(ctx.db, ctx.now).filter(
		t =>
			t.retiredAt === null &&
			(t.pool === pool ||
				t.datasets.some(d => onPool(pool, d)) ||
				(t.kind === 'cron' && t.command.includes(`/mnt/${pool}`))),
	);
	const attachments = ctx.db
		.prepare(
			`SELECT dataset, type, names FROM dataset_attachments
        WHERE retired_at IS NULL AND (dataset = ? OR dataset LIKE ? ESCAPE '\\')
        ORDER BY dataset, type`,
		)
		.all(pool, `${pool.replace(/[\\%_]/g, '\\$&')}/%`) as { dataset: string; type: string; names: string }[];

	const named = new Map<string, number>();
	let wakes = 0;
	for (const a of annotateAttributions(ctx.db, primaryAttributions(ctx.db, pool, ctx.now - WAKE_WINDOW))) {
		wakes++;
		if (a.scheduled) named.set(a.scheduled.name, (named.get(a.scheduled.name) ?? 0) + 1);
	}
	const namedCount = [...named.values()].reduce((s, n) => s + n, 0);

	const facts: InspectionFact[] = [
		...tasks.map(t => ({ label: `Task · ${displayName(t)}`, value: displaySchedule(t) })),
		...attachments.map(a => ({ label: `${a.type} · ${parseNames(a.names)}`, value: a.dataset })),
		...[...named].map(([name, n]) => ({ label: `Woke it · ${name}`, value: `${n}× in 7d` })),
	];
	return check({
		id: 'configured',
		input: 'Which configured task, share or app',
		issues: [236, 235],
		status: 'shipped',
		verdict: tasks.length + attachments.length + namedCount > 0 ? 'info' : 'none',
		summary: `${tasks.length} scheduled task${tasks.length === 1 ? '' : 's'} and ${attachments.length} share/app attachment${
			attachments.length === 1 ? '' : 's'
		} on this pool; ${namedCount} of ${wakes} attributed wakes in 7d started when a task was due.`,
		facts,
	});
}

function parseNames(raw: string): string {
	try {
		const v = JSON.parse(raw);
		return Array.isArray(v) ? v.join(', ') : String(v);
	} catch {
		return raw;
	}
}

type PrimaryRow = {
	wake_event_id: number;
	pool: string;
	dataset: string | null;
	process_name: string;
	raw_process_name: string | null;
	container_name: string | null;
	source: string;
	confidence: string;
	first_event_at: number;
	known_cause: string | null;
};

function primaryAttributions(db: Database, pool: string, from: number): PrimaryRow[] {
	return db
		.prepare(`
      SELECT wa.wake_event_id, we.pool AS pool, wa.dataset, wa.process_name, wa.raw_process_name,
             wa.container_name, wa.source, wa.confidence, wa.first_event_at, ai.known_cause
        FROM wake_events we
        JOIN wake_attributions wa ON wa.wake_event_id = we.id AND wa.is_primary = 1
        LEFT JOIN attribution_identities ai ON ai.id = wa.identity_id
       WHERE we.pool = ? AND we.woken_at >= ?
    `)
		.all(pool, from) as PrimaryRow[];
}

function unexplainedWakes(ctx: Ctx, pool: string): InspectionCheck {
	const from = ctx.now - WAKE_WINDOW;
	const total = (
		ctx.db.prepare('SELECT COUNT(*) AS n FROM wake_events WHERE pool = ? AND woken_at >= ?').get(pool, from) as {
			n: number;
		}
	).n;
	const primaries = primaryAttributions(ctx.db, pool, from);
	const weak = primaries.filter(p => p.confidence === 'low' || p.confidence === 'unknown').length;
	const none = total - primaries.length;
	return check({
		id: 'unexplained',
		input: 'Recurring unexplained wakes',
		issues: [76],
		status: 'not_planned',
		verdict: total === 0 ? 'none' : 'info',
		summary:
			total === 0
				? 'No wakes in 7d.'
				: `${none + weak} of ${total} wakes in 7d have no cause above low confidence. No recurrence analysis is run.`,
		facts: [
			{ label: 'Wakes, 7d', value: String(total) },
			{ label: 'No attribution', value: String(none) },
			{ label: 'Low/unknown confidence', value: String(weak) },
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

function poolKnowledge(ctx: Ctx, pool: string): InspectionCheck {
	const causes = new Map<string, { n: number; label: string | null; source: string }>();
	for (const p of primaryAttributions(ctx.db, pool, ctx.now - WAKE_WINDOW)) {
		const key = p.container_name || p.process_name;
		const cur = causes.get(key);
		if (cur) cur.n++;
		else
			causes.set(key, {
				n: 1,
				label: p.known_cause ? (programById(p.known_cause)?.label ?? p.known_cause) : null,
				source: p.source,
			});
	}
	const ranked = [...causes].sort((a, b) => b[1].n - a[1].n);
	const files = ranked.filter(([, c]) => c.source === 'file');
	const recognised = files.filter(([, c]) => c.label !== null).length;
	return check({
		id: 'knowledge',
		input: 'What a program is, and per-cause guidance',
		issues: [172, 175, 180, 182],
		status: 'not_built',
		verdict: ranked.length === 0 ? 'none' : 'info',
		summary:
			ranked.length === 0
				? 'No attributed wakes in 7d.'
				: `${recognised} of ${files.length} waking programs are recognised by the knowledge base; non-file causes bypass it (#180). Per-cause guidance is not rendered yet.`,
		facts: ranked.slice(0, 8).map(([name, c]) => ({
			label: `${name}${c.source !== 'file' ? ` (${c.source})` : ''}`,
			value: `${c.n}× · ${c.label ?? (c.source === 'file' ? 'unrecognised' : 'not KB-matched')}`,
		})),
	});
}

function diskChecks(ctx: Ctx, pool: string, m: Member, members: Member[]): InspectionCheck[] {
	return [
		diskSleep(ctx, m),
		diskRestart(ctx, pool, m),
		diskPeers(ctx, pool, m, members),
		diskAlwaysOn(ctx, pool, m, members),
		check({
			id: 'quiet_gap',
			input: 'The quiet gap the drive never got',
			issues: [226],
			status: 'not_planned',
			verdict: 'none',
			summary: 'Dropped from #226: the timeline already shows the IO that kept the drive awake.',
		}),
		diskPlatter(ctx, m),
		check({
			id: 'power_config',
			input: 'Power configuration as reported',
			issues: [20],
			status: 'not_built',
			verdict: 'info',
			summary: 'Support panel only; concludes nothing. EPC timers from the drive are not ingested yet.',
			facts: [
				{ label: 'Configured in TrueNAS', value: m.standby === null ? 'not reported' : standbyLabel(m.standby) },
				{ label: 'Reported by the drive', value: 'not ingested' },
			],
		}),
	];
}

function diskSleep(ctx: Ctx, m: Member): InspectionCheck {
	const covered = coveredSeconds(ctx.db, ctx.now - DAY, ctx.now);
	const share = sleepShare(ctx.db, m.diskId, ctx.now - DAY, ctx.now, covered);
	const naps = sleepCount(ctx.db, m.diskId, ctx.now - WAKE_WINDOW, ctx.now + 1);
	const last = lastSleep(ctx.db, m.diskId);
	return check({
		id: 'sleep',
		input: 'Is it sleeping (state history)',
		issues: [220],
		status: 'shipped',
		verdict: share === null ? 'unknown' : last === null ? 'flag' : 'info',
		summary:
			share === null
				? 'Not observed long enough to measure.'
				: `Asleep ${pct(share)} of the last 24h; ${naps} nap${naps === 1 ? '' : 's'} in 7d.`,
		facts: [
			{ label: 'Asleep, last 24h', value: share === null ? 'unknown' : pct(share) },
			{ label: 'Naps, 7d', value: String(naps) },
			{ label: 'Last asleep', value: ago(ctx.now, last) },
		],
	});
}

function diskRestart(ctx: Ctx, pool: string, m: Member): InspectionCheck {
	const lost = standbyLost(ctx.db, m.diskId, ctx.now);
	const last = lastSleep(ctx.db, m.diskId);
	const restarts = ctx.db
		.prepare('SELECT COUNT(*) AS n, MAX(started_at) AS t FROM daemon_sessions WHERE started_at > ?')
		.get(last ?? 0) as { n: number; t: number | null };
	return withAlerts(
		check({
			id: 'restart',
			input: 'Stopped sleeping after restart',
			issues: [127],
			status: 'shipped',
			verdict: lost ? 'flag' : last === null ? 'unknown' : 'ok',
			summary: lost
				? 'Slept regularly until a SpinWatch restart and not since — the standby timer was likely dropped.'
				: last === null
					? 'Never observed asleep, so a restart cannot be blamed.'
					: 'Has slept since its last restart.',
			facts: [
				{ label: 'Last asleep', value: ago(ctx.now, last) },
				{ label: 'SpinWatch starts since', value: String(restarts.n) },
			],
		}),
		ctx,
		['drive_never_sleeps'],
		pool,
		m.diskId,
	);
}

function diskPeers(ctx: Ctx, pool: string, m: Member, members: Member[]): InspectionCheck {
	const base = {
		id: 'peers',
		input: 'Pool member not sleeping like its peers',
		issues: [291],
		status: 'shipped' as const,
	};
	if (pool === '' || members.length < 2)
		return check({ ...base, verdict: 'none', summary: 'No pool-mates to compare against.' });
	const from = Math.max(ctx.now - PEER_WINDOW_SECONDS, m.joinedAt);
	const peers = members
		.filter(p => p.diskId !== m.diskId)
		.map(p => ({ name: p.name, naps: sleepCount(ctx.db, p.diskId, from, ctx.now) }));
	const own = sleepCount(ctx.db, m.diskId, from, ctx.now);
	const facts = [
		{ label: 'This drive', value: `${own} nap${own === 1 ? '' : 's'}` },
		...peers.map(p => ({ label: p.name, value: `${p.naps} nap${p.naps === 1 ? '' : 's'}` })),
	];
	const window = hours(ctx.now - from);
	if (ctx.now - from < MIN_OBSERVED_SECONDS)
		return check({ ...base, verdict: 'unknown', summary: `Only ${window} in the pool — too soon to compare.`, facts });
	const awake = stayedAwake(ctx.db, m.diskId, from, ctx.now);
	const peersSlept = peers.some(p => p.naps >= MIN_PEER_NAPS);
	const flagged = awake && peersSlept;
	return withAlerts(
		check({
			...base,
			verdict: flagged ? 'flag' : own > 0 ? 'ok' : 'info',
			summary: flagged
				? `No standby in ${window} while a pool-mate slept ${Math.max(...peers.map(p => p.naps))} times.`
				: own > 0
					? `Slept ${own} times in ${window}, like its pool-mates.`
					: `No standby in ${window}, but neither pool-mate slept ${MIN_PEER_NAPS}+ times either.`,
			facts,
		}),
		ctx,
		['pool_member_not_sleeping'],
		pool,
		m.diskId,
	);
}

function diskAlwaysOn(ctx: Ctx, pool: string, m: Member, members: Member[]): InspectionCheck {
	const mates = members.filter(p => p.diskId !== m.diskId && p.standby !== null).map(p => standbyLabel(p.standby!));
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
			verdict: m.standby === null ? 'unknown' : m.standby === ALWAYS_ON ? 'flag' : 'ok',
			summary:
				m.standby === null
					? 'TrueNAS has not reported this drive’s HDD Standby (no platform key, or a probe predating #291).'
					: m.standby === ALWAYS_ON
						? 'TrueNAS is told never to spin this drive down.'
						: `Configured to spin down after ${standbyLabel(m.standby)} of quiet. Whether the drive honours it is not readable.`,
			facts,
		}),
		ctx,
		['standby_disabled'],
		pool,
		m.diskId,
	);
}

// #229's hypothesised signature is a wake whose platter did no work; shown as
// data only, since the issue forbids advice before a live test.
function diskPlatter(ctx: Ctx, m: Member): InspectionCheck {
	const row = ctx.db
		.prepare(`
      SELECT COUNT(*) AS wakes,
             SUM(wed.io_sampled = 1 AND wed.io_reset = 0 AND COALESCE(wed.io_reads, 0) + COALESCE(wed.io_writes, 0) = 0) AS idle,
             SUM(wed.io_sampled = 1 AND wed.io_reset = 0 AND COALESCE(wed.io_reads, 0) + COALESCE(wed.io_writes, 0) > 0) AS busy
        FROM wake_event_disks wed
        JOIN wake_events we ON we.id = wed.wake_event_id
       WHERE wed.disk_id = ? AND we.woken_at >= ?
    `)
		.get(m.diskId, ctx.now - WAKE_WINDOW) as { wakes: number; idle: number | null; busy: number | null };
	const idle = row.idle ?? 0;
	const busy = row.busy ?? 0;
	return check({
		id: 'temp_poll',
		input: 'The 5-minute temperature poll',
		issues: [229],
		status: 'not_built',
		verdict: row.wakes === 0 ? 'none' : 'info',
		summary:
			row.wakes === 0
				? 'No wakes in 7d.'
				: `${idle} of ${row.wakes} wakes in 7d moved no data on the platter — a command, not a file access. Evidence only; no advice until #229 is tested live.`,
		facts: [
			{ label: 'Wakes, 7d', value: String(row.wakes) },
			{ label: 'Platter idle', value: String(idle) },
			{ label: 'Platter did IO', value: String(busy) },
			{ label: 'Not measured', value: String(row.wakes - idle - busy) },
		],
	});
}
