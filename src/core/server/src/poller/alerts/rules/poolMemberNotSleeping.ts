import type { Database } from 'bun:sqlite';
import { parentDevice } from '../../vdevState';
import { monitoredPools } from '../monitoredPools';
import type { AlertContext, AlertRule, RuleDraft } from '../types';
import { unsupportedDiskIds } from '../unsupported';
import { sleepCount, standbyLost } from './driveNeverSleeps';
import { coveredSeconds } from './poolStoppedSleeping';
import { probeIsRecording } from './probeUnreachable';
import { ALWAYS_ON } from './standbyDisabled';

// A pool member that has not reached standby while a pool-mate slept repeatedly
// over the same window (#291). Peers share the pool's workload, so their naps
// are the evidence that standby was reachable; no timer register is consulted.
// UNVALIDATED(#331): that peers nap in step. If a mirror serves a steady read
// load from one side, this raises on a healthy member.
export const PEER_WINDOW_SECONDS = 48 * 3600;
export const MIN_OBSERVED_SECONDS = 12 * 3600;
export const MIN_PEER_NAPS = 2;
const MIN_COVERAGE_SHARE = 0.5;

type Member = { diskId: number; name: string; joinedAt: number; unsupported: boolean };

// Why the rule did or did not raise for one member, checked in the rule's order.
export type PeerOutcome =
	| 'raises'
	| 'not_recording'
	| 'unsupported'
	| 'too_soon'
	| 'under_observed'
	| 'slept'
	| 'unobserved'
	| 'standby_lost'
	| 'always_on'
	| 'peers_did_not_sleep';

export type PeerObservation = {
	diskId: number;
	pool: string;
	joinedAt: number;
	from: number;
	ownNaps: number;
	peers: { diskId: number; name: string; naps: number }[];
	outcome: PeerOutcome;
};

// What the rule sees for every member of a monitored pool of two or more; evaluate raises from it.
// Nap counts are taken only for members that reach the peer gate, unless `all` is set.
export function observePeers(ctx: AlertContext, all = false): PeerObservation[] {
	const recording = probeIsRecording(ctx);
	if (!all && !recording) return [];
	const monitored = monitoredPools(ctx.db);
	const rows = ctx.db
		.prepare(`
      SELECT d.id AS disk_id, COALESCE(d.label, pm.device, 'disk ' || d.id) AS name, pm.pool AS pool,
             pm.device AS device, pm.id AS membership_id
      FROM disks d
      JOIN pool_memberships pm ON pm.disk_id = d.id AND pm.left_at IS NULL
      WHERE pm.pool != ''
    `)
		.all() as { disk_id: number; name: string; pool: string; device: string; membership_id: number }[];

	const stay = stayStart(ctx.db);
	const unsupported = unsupportedDiskIds(ctx.db);
	const nonData = nonDataMembers(ctx.config.pool_status);
	const byPool = new Map<string, Member[]>();
	for (const r of rows) {
		if (!monitored.has(r.pool) || nonData.has(`${r.pool}\0${r.device}`)) continue;
		const joinedAt = stay(r.membership_id);
		const m = { diskId: r.disk_id, name: r.name, joinedAt, unsupported: unsupported.has(r.disk_id) };
		const list = byPool.get(r.pool);
		if (list) list.push(m);
		else byPool.set(r.pool, [m]);
	}

	const out: PeerObservation[] = [];
	for (const [pool, members] of byPool) {
		if (members.length < 2) continue;
		for (const m of members) out.push(observeMember(ctx, recording, pool, m, members, all));
	}
	return out;
}

// Follow consecutive rows so a pool move at the same timestamp ends the stay.
function stayStart(db: Database): (membershipId: number) => number {
	const q = db.prepare(`
      WITH RECURSIVE stay(id, disk_id, pool, joined_at) AS (
        SELECT id, disk_id, pool, joined_at FROM pool_memberships WHERE id = ?
        UNION ALL
        SELECT p.id, p.disk_id, p.pool, p.joined_at FROM stay s
        JOIN pool_memberships p ON p.id = (
          SELECT id FROM pool_memberships WHERE disk_id = s.disk_id AND id < s.id ORDER BY id DESC LIMIT 1
        )
        WHERE p.pool = s.pool AND p.left_at = s.joined_at AND p.joined_at <= s.joined_at
      )
      SELECT MIN(joined_at) AS t FROM stay`);
	return membershipId => (q.get(membershipId) as { t: number }).t;
}

// Data disks only (owner, #380): log, cache, special and dedup devices carry a
// different workload, so naps do not compare across roles. No class reads as data.
function nonDataMembers(poolStatus: string | undefined): Set<string> {
	const out = new Set<string>();
	let parsed: unknown;
	try {
		parsed = JSON.parse(poolStatus ?? '{}');
	} catch {
		return out;
	}
	if (!parsed || typeof parsed !== 'object') return out;
	for (const [pool, rec] of Object.entries(parsed as Record<string, unknown>)) {
		const vdevs = (rec as { vdevs?: unknown } | null)?.vdevs;
		if (!Array.isArray(vdevs)) continue;
		for (const v of vdevs as { device?: unknown; class?: unknown }[]) {
			if (typeof v?.device === 'string' && typeof v.class === 'string' && v.class !== 'data')
				out.add(`${pool}\0${parentDevice(v.device)}`);
		}
	}
	return out;
}

function observeMember(
	ctx: AlertContext,
	recording: boolean,
	pool: string,
	m: Member,
	members: Member[],
	all: boolean,
): PeerObservation {
	const from = Math.max(ctx.now - PEER_WINDOW_SECONDS, m.joinedAt);
	let peers: PeerObservation['peers'] | null = null;
	const countPeers = () => {
		peers ??= members
			.filter(p => p.diskId !== m.diskId && !p.unsupported)
			.map(p => ({
				diskId: p.diskId,
				name: p.name,
				naps: sleepCount(ctx.db, p.diskId, Math.max(from, p.joinedAt), ctx.now),
			}));
		return peers;
	};
	const outcome = ((): PeerOutcome => {
		if (!recording) return 'not_recording';
		if (m.unsupported) return 'unsupported';
		if (ctx.now - from < MIN_OBSERVED_SECONDS) return 'too_soon';
		if (coveredSeconds(ctx.db, from, ctx.now) < MIN_COVERAGE_SHARE * (ctx.now - from)) return 'under_observed';
		// Not awake is not asleep: a drive read only as unreadable was never observed either way.
		if (!stayedAwake(ctx.db, m.diskId, from, ctx.now))
			return wasAsleep(ctx.db, m.diskId, from, ctx.now) ? 'slept' : 'unobserved';
		// drive_never_sleeps names the cause for a drive that lost standby at a restart.
		if (standbyLost(ctx.db, m.diskId, ctx.now)) return 'standby_lost';
		// standby_disabled names an Always On drive from registration.
		if (hddStandby(ctx.db, m.diskId) === ALWAYS_ON) return 'always_on';
		if (!countPeers().some(p => p.naps >= MIN_PEER_NAPS)) return 'peers_did_not_sleep';
		return 'raises';
	})();
	const detail = all || outcome === 'raises';
	return {
		diskId: m.diskId,
		pool,
		joinedAt: m.joinedAt,
		from,
		ownNaps: detail ? sleepCount(ctx.db, m.diskId, from, ctx.now) : 0,
		peers: detail ? countPeers() : [],
		outcome,
	};
}

function wasAsleep(db: Database, diskId: number, from: number, to: number): boolean {
	const row = db
		.prepare(
			`SELECT EXISTS(SELECT 1 FROM disk_states WHERE disk_id = ? AND tier = 'sleep' AND recorded_at > ? AND recorded_at <= ?)
           OR COALESCE((SELECT tier FROM disk_states WHERE disk_id = ? AND recorded_at <= ? ORDER BY recorded_at DESC LIMIT 1), '') = 'sleep'
           AS asleep`,
		)
		.get(diskId, from, to, diskId, from) as { asleep: number };
	return row.asleep === 1;
}

export const poolMemberNotSleepingRule: AlertRule = {
	id: 'pool_member_not_sleeping',
	evaluate(ctx: AlertContext): RuleDraft[] {
		return observePeers(ctx)
			.filter(o => o.outcome === 'raises')
			.map(o => memberDraft(ctx, o));
	},
};

function memberDraft(ctx: AlertContext, o: PeerObservation): RuleDraft {
	const sleepers = o.peers.filter(p => p.naps > 0);
	const naps = sleepers.map(p => p.naps);
	const since =
		o.from === o.joinedAt
			? `since joining ${Math.floor((ctx.now - o.from) / 3600)}h ago`
			: `in ${PEER_WINDOW_SECONDS / 3600}h`;
	const own = hddStandby(ctx.db, o.diskId);
	const target = sleepers.map(p => hddStandby(ctx.db, p.diskId));
	return {
		key: `disk:${o.diskId}`,
		severity: 'warn',
		title: 'No standby while other pool members enter it',
		detail: `No standby ${since}; ${peerPhrase(o.peers.length, naps)}. ${settingSentence(own, target)}`,
		diskId: o.diskId,
		pool: o.pool,
		surface: 'inline',
		context: {
			disk_id: o.diskId,
			pool: o.pool,
			peer_naps: naps,
			window_from: o.from,
			hdd_standby: own,
			peer_hdd_standby: target,
		},
	};
}

export function hddStandby(db: Database, diskId: number): string | null {
	const row = db.prepare('SELECT hdd_standby FROM disks WHERE id = ?').get(diskId) as {
		hdd_standby: string | null;
	} | null;
	return row?.hdd_standby ?? null;
}

// Configured intent, quoted as TrueNAS states it; it explains, it never decides.
// The peers' value is the target, since the drive's own default may be the problem.
export function settingSentence(own: string | null, peers: (string | null)[]): string {
	const known = peers.filter((v): v is string => v !== null);
	if (own === null || known.length !== peers.length) return "Compare its HDD Standby with the other pool members'.";
	const distinct = [...new Set(known)];
	if (distinct.length === 1 && distinct[0] === own) return `HDD Standby already matches (${standbyLabel(own)}).`;
	const others = peers.length > 1 ? 'other pool members' : 'the other pool member';
	return `Set to ${standbyLabel(own)}; ${others} ${joinList(distinct.map(standbyLabel))}.`;
}

export function standbyLabel(value: string): string {
	if (value === 'ALWAYS ON') return 'Always On';
	return /^\d+$/.test(value) ? `${value} min` : value;
}

// Observed, and never in standby, across [from, to]. A drive we could not read
// is unknown rather than awake.
export function stayedAwake(db: Database, diskId: number, from: number, to: number): boolean {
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

function peerPhrase(peerCount: number, naps: number[]): string {
	const times = `${joinList(naps.map(String))} times`;
	if (peerCount === 1) return `the other pool member entered standby ${times}`;
	if (naps.length === peerCount) return `other pool members entered standby ${times}`;
	return `${naps.length} of ${peerCount} other pool members entered standby ${times}`;
}

export function joinList(items: string[]): string {
	if (items.length <= 1) return items.join('');
	return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}
