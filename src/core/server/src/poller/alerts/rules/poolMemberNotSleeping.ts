import type { Database } from 'bun:sqlite';
import { monitoredPools } from '../monitoredPools';
import type { AlertContext, AlertRule, RuleDraft } from '../types';
import { sleepCount, standbyLost } from './driveNeverSleeps';
import { coveredSeconds } from './poolStoppedSleeping';
import { probeIsRecording } from './probeUnreachable';

// A pool member that has not reached standby while a pool-mate slept repeatedly
// over the same window (#291). Peers share the pool's workload, so their naps
// are the evidence that standby was reachable; no timer register is consulted.
// UNVALIDATED(#331): that peers nap in step. If a mirror serves a steady read
// load from one side, this raises on a healthy member.
const WINDOW_SECONDS = 48 * 3600;
const MIN_OBSERVED_SECONDS = 12 * 3600;
const MIN_PEER_NAPS = 2;
const MIN_COVERAGE_SHARE = 0.5;

type Member = { diskId: number; name: string; joinedAt: number };

export const poolMemberNotSleepingRule: AlertRule = {
	id: 'pool_member_not_sleeping',
	evaluate(ctx: AlertContext): RuleDraft[] {
		if (!probeIsRecording(ctx)) return [];

		const monitored = monitoredPools(ctx.db);
		const rows = ctx.db
			.prepare(`
        SELECT d.id AS disk_id, COALESCE(d.label, pm.device, 'disk ' || d.id) AS name, pm.pool AS pool,
               pm.joined_at AS joined_at
        FROM disks d
        JOIN pool_memberships pm ON pm.disk_id = d.id AND pm.left_at IS NULL
        WHERE pm.pool != ''
      `)
			.all() as { disk_id: number; name: string; pool: string; joined_at: number }[];

		const byPool = new Map<string, Member[]>();
		for (const r of rows) {
			if (!monitored.has(r.pool)) continue;
			const m = { diskId: r.disk_id, name: r.name, joinedAt: r.joined_at };
			const list = byPool.get(r.pool);
			if (list) list.push(m);
			else byPool.set(r.pool, [m]);
		}

		const drafts: RuleDraft[] = [];
		for (const [pool, members] of byPool) {
			if (members.length < 2) continue;
			for (const m of members) {
				const draft = evaluateMember(ctx, pool, m, members);
				if (draft) drafts.push(draft);
			}
		}
		return drafts;
	},
};

function evaluateMember(ctx: AlertContext, pool: string, m: Member, members: Member[]): RuleDraft | null {
	const windowStart = ctx.now - WINDOW_SECONDS;
	const from = Math.max(windowStart, m.joinedAt);
	if (ctx.now - from < MIN_OBSERVED_SECONDS) return null;
	if (coveredSeconds(ctx.db, from, ctx.now) < MIN_COVERAGE_SHARE * (ctx.now - from)) return null;
	if (!stayedAwake(ctx.db, m.diskId, from, ctx.now)) return null;
	// drive_never_sleeps names the cause for a drive that lost standby at a restart.
	if (standbyLost(ctx.db, m.diskId, ctx.now)) return null;

	const peers = members.filter(p => p.diskId !== m.diskId);
	const sleepers = peers
		.map(p => ({ ...p, naps: sleepCount(ctx.db, p.diskId, from, ctx.now) }))
		.filter(p => p.naps > 0);
	if (!sleepers.some(p => p.naps >= MIN_PEER_NAPS)) return null;
	const naps = sleepers.map(p => p.naps);

	const since =
		from === m.joinedAt
			? `since it joined ${pool} ${Math.floor((ctx.now - from) / 3600)} hours ago`
			: `in the last ${WINDOW_SECONDS / 3600} hours`;
	const own = hddStandby(ctx.db, m.diskId);
	const target = sleepers.map(p => hddStandby(ctx.db, p.diskId));
	return {
		key: `disk:${m.diskId}`,
		severity: 'warn',
		title: `${m.name} isn't sleeping like the rest of ${pool}`,
		detail: `${m.name} has not reached standby ${since}. ${peerSentence(pool, peers.length, naps)} over the same window. ${settingSentence(m.name, own, target)}`,
		context: {
			disk_id: m.diskId,
			pool,
			peer_naps: naps,
			window_from: from,
			hdd_standby: own,
			peer_hdd_standby: target,
		},
	};
}

function hddStandby(db: Database, diskId: number): string | null {
	const row = db.prepare('SELECT hdd_standby FROM disks WHERE id = ?').get(diskId) as {
		hdd_standby: string | null;
	} | null;
	return row?.hdd_standby ?? null;
}

// Configured intent, quoted as TrueNAS states it; it explains, it never decides.
// The peers' value is the target, since the drive's own default may be the problem.
function settingSentence(name: string, own: string | null, peers: (string | null)[]): string {
	const known = peers.filter((v): v is string => v !== null);
	if (own === null || known.length !== peers.length) {
		return "Compare its HDD Standby setting in TrueNAS with its pool-mates'.";
	}
	const distinct = [...new Set(known)];
	if (distinct.length === 1 && distinct[0] === own) {
		return `Its HDD Standby setting already matches its pool-mates' (${standbyLabel(own)}).`;
	}
	const plural = peers.length > 1 ? 'its pool-mates are' : 'its pool-mate is';
	return `${name} is set to ${standbyLabel(own)} in TrueNAS; ${plural} set to ${joinList(distinct.map(standbyLabel))}.`;
}

function standbyLabel(value: string): string {
	if (value === 'ALWAYS ON') return 'Always On';
	return /^\d+$/.test(value) ? `${value} minutes` : value;
}

// Observed, and never in standby, across [from, to]. A drive we could not read
// is unknown rather than awake.
function stayedAwake(db: Database, diskId: number, from: number, to: number): boolean {
	const carry = db
		.prepare('SELECT tier FROM disk_states WHERE disk_id = ? AND recorded_at <= ? ORDER BY recorded_at DESC LIMIT 1')
		.get(diskId, from) as { tier: string } | null;
	const row = db
		.prepare(
			`SELECT SUM(tier = 'sleep') AS slept, SUM(tier IN ('spinning', 'low_power')) AS awake
         FROM disk_states WHERE disk_id = ? AND recorded_at > ? AND recorded_at <= ?`,
		)
		.get(diskId, from, to) as { slept: number | null; awake: number | null };
	if (carry?.tier === 'sleep' || (row.slept ?? 0) > 0) return false;
	return (row.awake ?? 0) > 0 || carry?.tier === 'spinning' || carry?.tier === 'low_power';
}

function peerSentence(pool: string, peerCount: number, naps: number[]): string {
	const times = `${joinList(naps.map(String))} ${naps.length === 1 && naps[0] === 1 ? 'time' : 'times'}`;
	if (peerCount === 1) return `Its pool-mate in ${pool} slept ${times}`;
	if (naps.length === peerCount) return `The other ${peerCount} members of ${pool} slept ${times}`;
	return `${naps.length} of the other ${peerCount} members of ${pool} slept ${times}`;
}

function joinList(items: string[]): string {
	if (items.length <= 1) return items.join('');
	return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}
