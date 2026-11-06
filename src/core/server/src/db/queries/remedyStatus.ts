import type { Database } from 'bun:sqlite';
import { isRemedyState, type RemedyId, type RemedyStatusView } from '@spinwatch/shared';

// The poll loop's last verdict per remedy (#427), with the history a lapse is judged on.
export type StoredRemedyStatus = {
	view: RemedyStatusView;
	stateSince: number;
	history: { inEffectAt: number | null; completeAt: number | null; loadedSeenAt: number | null };
	checkedAt: number;
};

type Row = {
	remedy_id: string;
	state: string;
	summary: string;
	facts: string;
	state_since: number;
	in_effect_at: number | null;
	complete_at: number | null;
	loaded_seen_at: number | null;
	in_effect: number | null;
	confirmed: number;
	checked_at: number;
};

function parseFacts(raw: string): RemedyStatusView['facts'] {
	try {
		const v = JSON.parse(raw) as unknown;
		return Array.isArray(v) ? (v as RemedyStatusView['facts']) : [];
	} catch {
		return [];
	}
}

export function readRemedyStatuses(db: Database): Map<RemedyId, StoredRemedyStatus> {
	const rows = db.query('SELECT * FROM remedy_status').all() as Row[];
	// A state this build does not know (a downgrade, a hand edit) reads as never checked.
	return new Map(
		rows
			.filter(r => isRemedyState(r.state))
			.map(r => [
				r.remedy_id as RemedyId,
				{
					view: {
						state: r.state as RemedyStatusView['state'],
						summary: r.summary,
						facts: parseFacts(r.facts),
						in_effect: r.in_effect === null ? null : r.in_effect === 1,
						confirmed: r.confirmed === 1,
					},
					stateSince: r.state_since,
					history: { inEffectAt: r.in_effect_at, completeAt: r.complete_at, loadedSeenAt: r.loaded_seen_at },
					checkedAt: r.checked_at,
				},
			]),
	);
}

// state_since moves only when the state does, so "lapsed since" survives every pass.
export function writeRemedyStatus(
	db: Database,
	id: RemedyId,
	view: RemedyStatusView,
	history: StoredRemedyStatus['history'],
	now: number,
): void {
	db.query(`
    INSERT INTO remedy_status (remedy_id, state, summary, facts, state_since, in_effect_at, complete_at, loaded_seen_at, in_effect, confirmed, checked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(remedy_id) DO UPDATE SET
      state_since  = CASE WHEN remedy_status.state = excluded.state THEN remedy_status.state_since ELSE excluded.state_since END,
      state        = excluded.state,
      summary      = excluded.summary,
      facts        = excluded.facts,
      in_effect_at = excluded.in_effect_at,
      complete_at  = excluded.complete_at,
      loaded_seen_at = excluded.loaded_seen_at,
      in_effect    = excluded.in_effect,
      confirmed    = excluded.confirmed,
      checked_at   = excluded.checked_at
  `).run(
		id,
		view.state,
		view.summary,
		JSON.stringify(view.facts),
		now,
		history.inEffectAt,
		history.completeAt,
		history.loadedSeenAt,
		view.in_effect === null ? null : view.in_effect ? 1 : 0,
		view.confirmed ? 1 : 0,
		now,
	);
}
