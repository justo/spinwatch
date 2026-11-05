import type { RemedyFacts, RemedyStatus } from './types';

export type RemedyHistory = RemedyFacts['history'];

export const EMPTY_HISTORY: RemedyHistory = { inEffectAt: null, completeAt: null, loadedSeenAt: null };

// What the next pass needs to call a fix lapsed; "not applied" starts it over,
// so an undo is never later read as a lapse.
export function nextHistory(prev: RemedyHistory, s: RemedyStatus, now: number): RemedyHistory {
	if (s.state === 'not_applied') return EMPTY_HISTORY;
	return {
		inEffectAt: s.inEffect === true ? now : prev.inEffectAt,
		completeAt: s.complete ? now : prev.completeAt,
		loadedSeenAt: s.inEffect === false ? (prev.loadedSeenAt ?? now) : s.inEffect === true ? null : prev.loadedSeenAt,
	};
}
