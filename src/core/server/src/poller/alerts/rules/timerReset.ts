import { remedyInPlace, systemChangesEnabled } from '@spinwatch/shared';
import { readRemedyStatuses } from '../../../db/queries/remedyStatus';
import { sleepMemberCutoff } from '../monitoredPools';
import { monitoredMembers, observeMembersTimerReset } from '../../../inspection';
import { elapsed } from '../../../inspection/timerReset';
import { timerResetEvidence, TRUENAS_VERSION_KEY } from '../../../remedies/context';
import { spindown } from '../../../remedies/spindown';
import { versionGate } from '../../../remedies/version';
import type { AlertRule, RuleDraft } from '../types';
import { probeIsRecording } from './probeUnreachable';

// The detail is compared on every pass, so a length that ticked each minute would rewrite the alert and emit SSE.
function coarse(seconds: number): number {
	const s = Math.floor(seconds);
	const step = s >= 3600 ? 3600 : s >= 900 ? 900 : 60;
	return s - (s % step);
}

export const timerResetRule: AlertRule = {
	id: 'timer_reset',
	supersededBy: ['standby_disabled', 'pool_member_not_sleeping'],
	evaluate(ctx): RuleDraft[] {
		const { db, config, now, pollIntervalSeconds } = ctx;
		const members = [...monitoredMembers(db, sleepMemberCutoff(db, config, now))].flatMap(([pool, disks]) =>
			disks.map(disk => ({ ...disk, pool })),
		);
		const observations = observeMembersTimerReset(db, members, now, {
			config,
			pollIntervalSeconds,
			recording: probeIsRecording(ctx),
		});
		const patchAvailable =
			systemChangesEnabled(config) &&
			versionGate(spindown.targets, config[TRUENAS_VERSION_KEY]) === 'targeted' &&
			!remedyInPlace(readRemedyStatuses(db).get(spindown.id)?.view);
		return members.flatMap((m): RuleDraft[] => {
			const o = observations.get(m.diskId)!;
			if (o.outcome !== 'raises') return [];
			const stretch = o.qualifying[0]!;
			const duration = `at least ${elapsed(coarse(stretch.seconds))}`;
			const offerPatch = patchAvailable && spindown.applies([timerResetEvidence(m, m.pool, o)]).length > 0;
			return [
				{
					key: `disk:${m.diskId}`,
					severity: 'warn',
					title: `Possible idle timer resets on ${m.name}`,
					detail: `Spinning for ${duration} with no platter I/O. HDD Standby is set to ${elapsed(o.timerSeconds!)}.`,
					diskId: m.diskId,
					pool: m.pool || null,
					context: offerPatch ? { remedy: spindown.id } : null,
				},
			];
		});
	},
};
