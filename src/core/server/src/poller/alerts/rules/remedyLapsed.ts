import { systemChangesEnabled } from '@spinwatch/shared';
import { readRemedyStatuses } from '../../../db/queries/remedyStatus';
import { TAGGED_STALE_SECONDS } from '../../loop/remedy-status';
import { REMEDIES } from '../../../remedies/registry';
import type { AlertRule, RuleDraft } from '../types';
import { probeIsRecording } from './probeUnreachable';

// A fix that was in effect and no longer is (#427). It names what changed and
// never re-applies anything: fixing it is the operator's confirmed action.
export const remedyLapsedRule: AlertRule = {
	id: 'remedy_lapsed',
	evaluate(ctx): RuleDraft[] {
		if (!systemChangesEnabled(ctx.config) || !probeIsRecording(ctx)) return [];
		const titles = new Map(REMEDIES.map(r => [r.id as string, r.title]));
		return [...readRemedyStatuses(ctx.db)].flatMap(([id, s]): RuleDraft[] => {
			// A verdict the loop stopped renewing (the kill switch, a stalled tick) is not a current lapse.
			if (s.view.state !== 'lapsed' || !titles.has(id) || ctx.now - s.checkedAt > TAGGED_STALE_SECONDS) return [];
			return [
				{
					key: id,
					severity: 'warn',
					title: `System change lapsed: ${titles.get(id)}`,
					detail: `${s.view.summary} See System changes for the steps to restore it.`,
					context: { remedy: id, since: s.stateSince },
				},
			];
		});
	},
};
