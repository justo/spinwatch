import type { Database } from 'bun:sqlite';
import { systemChangesEnabled } from '@spinwatch/shared';
import { getConfig } from '../db';
import { listPoolMonitoring } from '../db/queries/poolMonitoring';
import { readRemedyStatuses } from '../db/queries/remedyStatus';
import { monitoredMembers, observeMembersTimerReset } from '../inspection';
import { elapsed, type TimerResetObservation } from '../inspection/timerReset';
import { ALWAYS_ON } from '../poller/alerts/rules/standbyDisabled';
import { probeIsRecordingAt } from '../presence';
import type { HostPool, TimerResetEvidence } from './types';
import type { ViewInputs } from './view';

// The read side of the remedies: everything here only reads the database, and
// nothing in `remedies/` outside this file touches it.

// The NAS's TrueNAS release, read from the middleware by the probe (#427); absent means unknown.
export const TRUENAS_VERSION_KEY = 'truenas_version';

// Never under /mnt, so never a place to save a script.
const BOOT_POOLS = new Set(['boot-pool', 'freenas-boot']);

function evidenceSummary(o: TimerResetObservation): string {
	const s = o.longestQuiet;
	if (o.qualifying.length === 0 || !s || o.timerSeconds === null) return '';
	const lead = `Spinning with no platter I/O for ${s.truncated ? 'at least ' : ''}${elapsed(s.seconds)}, past its ${elapsed(o.timerSeconds)} standby timer`;
	return o.outcome === 'not_recording' ? `${lead}, measured before the probe stopped recording.` : `${lead}.`;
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
				summary: evidenceSummary(o),
			},
		];
	});
}

// SSD-only pools first (nothing there spins), then HDD pools set never to sleep.
export function hostPools(db: Database): HostPool[] {
	const ssd = listPoolMonitoring(db)
		.filter(p => p.state === 'flash_only' && !BOOT_POOLS.has(p.pool))
		.map((p): HostPool => ({ pool: p.pool, kind: 'ssd' }));
	const alwaysOn = [...monitoredMembers(db)]
		.filter(
			([pool, ms]) => pool !== '' && !BOOT_POOLS.has(pool) && ms.length > 0 && ms.every(m => m.standby === ALWAYS_ON),
		)
		.map(([pool]): HostPool => ({ pool, kind: 'always_on' }));
	return [...ssd, ...alwaysOn];
}

export function remedyInputs(db: Database, now: number, pollIntervalSeconds?: number): ViewInputs {
	const config = getConfig(db);
	if (!systemChangesEnabled(config)) {
		return { enabled: false, evidence: [], context: { hostPools: [] }, version: null };
	}
	return {
		enabled: true,
		evidence: gatherEvidence(db, now, pollIntervalSeconds),
		context: { hostPools: hostPools(db) },
		version: config[TRUENAS_VERSION_KEY] || null,
		statuses: new Map([...readRemedyStatuses(db)].map(([id, s]) => [id, s.view])),
	};
}
