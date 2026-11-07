import type { Database } from 'bun:sqlite';
import { systemChangesEnabled } from '@spinwatch/shared';
import { getConfig } from '../db';
import { listPoolMonitoring } from '../db/queries/poolMonitoring';
import { getPlatformCredentialInfo } from '../db/queries/platformCredential';
import { getRemedyManaged } from '../db/queries/remedyManaged';
import { readRemedyStatuses } from '../db/queries/remedyStatus';
import { getRemedyWriteKeyInfo } from '../db/queries/remedyWriteKey';
import { monitoredMembers, observeMembersTimerReset } from '../inspection';
import { driveTimer, elapsed, type TimerResetObservation, timerResetCheck } from '../inspection/timerReset';
import { ALWAYS_ON } from '../poller/alerts/rules/standbyDisabled';
import { probeIsRecordingAt } from '../presence';
import { REMEDIES } from './registry';
import type { HostPool, TimerResetEvidence } from './types';
import type { ManagedFacts, ViewInputs } from './view';

// The read side of the remedies: everything here only reads the database, and
// nothing in `remedies/` outside this file touches it.

// The NAS's TrueNAS release, read from the middleware by the probe (#427); absent means unknown.
// PATCH /api/config refuses it (PROBE_OWNED_CONFIG_KEYS), since #430 will gate on it.
export const TRUENAS_VERSION_KEY = 'truenas_version';

// Never under /mnt, so never a place to save a script.
const BOOT_POOLS = new Set(['boot-pool', 'freenas-boot']);

// Healthy enough that a Post Init entry can read a script from it.
const USABLE_HEALTH = new Set(['ONLINE', 'DEGRADED']);
const SLEEP_LOOKBACK_SECONDS = 7 * 86400;

// A raised row's own summary, so the offer carries the inspection's alternative
// explanations (a drive timer that differs, reduced-RPM idle) rather than a re-derived lead.
function evidenceSummary(o: TimerResetObservation, now: number): string {
	const s = o.longestQuiet;
	if (o.qualifying.length === 0 || !s || o.timerSeconds === null) return '';
	if (o.outcome === 'raises') return timerResetCheck(o, now).summary;
	const lead = `Spinning with no platter I/O for ${s.truncated ? 'at least ' : ''}${elapsed(s.seconds)}, past its ${elapsed(o.timerSeconds)} standby timer`;
	return `${lead}, measured before the probe stopped recording.`;
}

export function gatherEvidence(db: Database, now: number, pollIntervalSeconds?: number): TimerResetEvidence[] {
	const config = getConfig(db);
	const recording = probeIsRecordingAt(config, now);
	const members = [...monitoredMembers(db)].flatMap(([pool, ms]) => ms.map(m => ({ ...m, pool })));
	const observed = observeMembersTimerReset(db, members, now, { pollIntervalSeconds, recording, config });
	return members.flatMap((m): TimerResetEvidence[] => {
		const o = observed.get(m.diskId);
		if (!o) return [];
		return [
			{
				kind: 'timer_reset',
				diskId: m.diskId,
				disk: m.name,
				pool: m.pool,
				model: m.model,
				outcome: o.outcome,
				qualifyingSeconds: o.qualifying.length > 0 ? (o.longestQuiet?.seconds ?? null) : null,
				driveTimerSeconds: typeof o.driveTimer === 'number' ? o.driveTimer : null,
				summary: evidenceSummary(o, now),
			},
		];
	});
}

// APM 1–127 lets the firmware spin a drive down whatever TrueNAS's HDD Standby says.
function apmSpinsDown(apm: string | null): boolean {
	return apm !== null && /^\d+$/.test(apm) && Number(apm) >= 1 && Number(apm) <= 127;
}

function sleptRecently(db: Database, diskIds: number[], now: number): Set<number> {
	if (diskIds.length === 0) return new Set();
	const rows = db
		.query(
			`SELECT DISTINCT disk_id FROM disk_states
       WHERE tier = 'sleep' AND recorded_at >= ? AND disk_id IN (${diskIds.map(() => '?').join(',')})`,
		)
		.all(now - SLEEP_LOOKBACK_SECONDS, ...diskIds) as { disk_id: number }[];
	return new Set(rows.map(r => r.disk_id));
}

// Pools that never sleep, so reading the script there wakes nothing. An Always On
// pool is positive evidence (every member set so, none spinning down on its own
// EPC or APM timer, none read asleep in a week); a pool where SpinWatch sees no
// spinning drive is only an absence of evidence, so it ranks after them.
export function hostPools(db: Database, now: number): HostPool[] {
	const pools = listPoolMonitoring(db);
	const usable = new Set(
		pools.filter(p => !BOOT_POOLS.has(p.pool) && USABLE_HEALTH.has(p.health ?? '')).map(p => p.pool),
	);
	const members = [...monitoredMembers(db)].filter(([pool, ms]) => usable.has(pool) && ms.length > 0);
	const slept = sleptRecently(
		db,
		members.flatMap(([, ms]) => ms.map(m => m.diskId)),
		now,
	);
	const alwaysOn = members
		.filter(([, ms]) =>
			ms.every(
				m =>
					m.standby === ALWAYS_ON &&
					typeof driveTimer(m.epc) !== 'number' &&
					!apmSpinsDown(m.apm) &&
					!slept.has(m.diskId),
			),
		)
		.map(([pool]): HostPool => ({ pool, kind: 'always_on' }));
	const ssd = pools
		.filter(p => p.state === 'flash_only' && usable.has(p.pool))
		.map((p): HostPool => ({ pool: p.pool, kind: 'ssd' }));
	return [...alwaysOn, ...ssd];
}

export function remedyInputs(db: Database, now: number, pollIntervalSeconds?: number): ViewInputs {
	const config = getConfig(db);
	if (!systemChangesEnabled(config)) {
		return { enabled: false, evidence: [], context: { hostPools: [] }, version: null };
	}
	return {
		enabled: true,
		evidence: gatherEvidence(db, now, pollIntervalSeconds),
		context: { hostPools: hostPools(db, now) },
		version: config[TRUENAS_VERSION_KEY] || null,
		statuses: new Map([...readRemedyStatuses(db)].map(([id, s]) => [id, s.view])),
		managed: managedFacts(db),
	};
}

export function managedFacts(db: Database): ManagedFacts {
	const recorded = new Map(
		REMEDIES.flatMap(r => {
			const m = getRemedyManaged(db, r.id);
			return m ? [[r.id, { init_ids: m.initIds, cron_ids: m.cronIds, applied_at: m.appliedAt }] as const] : [];
		}),
	);
	return { key: getRemedyWriteKeyInfo(db), platformConfigured: getPlatformCredentialInfo(db) !== null, recorded };
}
