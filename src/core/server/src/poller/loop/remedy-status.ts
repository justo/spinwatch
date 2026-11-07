import type { Database } from 'bun:sqlite';
import { systemChangesEnabled } from '@spinwatch/shared';
import { getConfig } from '../../db';
import { deleteConfig, upsertConfig } from '../../db/queries/config';
import { ENTRIES_CHANGED_KEY, listRemedyManagedIds } from '../../db/queries/remedyManaged';
import { recordMarker } from '../../db/queries/changeMarkers';
import { readRemedyStatuses, writeRemedyStatus } from '../../db/queries/remedyStatus';
import { failureLatch, type FailureLatch, type Logger } from '../../log';
import { TRUENAS_VERSION_KEY } from '../../remedies/context';
import { readTaggedEntries, type TaggedEntries } from '../../remedies/facts';
import { EMPTY_HISTORY, nextHistory, type RemedyHistory } from '../../remedies/history';
import { REMEDIES } from '../../remedies/registry';
import { REMEDY_TAG_PREFIX } from '../../remedies/tag';
import { versionGate } from '../../remedies/version';
import type { Remedy, RemedyFacts, RemedyStatus } from '../../remedies/types';
import { ProbeHttpError, type ProbeClient, type ProbeInfo } from '../probe-client';

// See the `poller/loop/remedy-status.ts` row in src/core/server/CLAUDE.md.

// Entries are configuration, so a middleware read every 5 min is plenty; one
// older than three of those is no longer an answer.
export const TAGGED_EVERY_SECONDS = 300;
export const TAGGED_STALE_SECONDS = 900;

export type Observed = Pick<RemedyFacts, 'drivetempLoaded' | 'initScripts' | 'cronJobs'>;

// Read-only: it records what it sees and never changes the NAS, whatever the verdict.
// A fix coming into effect, or undone after it was, is a change the before/after (#428)
// can be read around. A lapse is not marked: the fix was meant to be in effect throughout.
function recordRemedyMarker(
	db: Database,
	r: Remedy,
	prev: RemedyHistory,
	s: RemedyStatus,
	now: number,
	bySpinWatch: boolean,
) {
	const entered = prev.inEffectAt === null && s.inEffect === true;
	const left = prev.inEffectAt !== null && s.state === 'not_applied';
	if (!entered && !left) return;
	recordMarker(db, {
		at: now,
		kind: entered ? 'remedy_entered' : 'remedy_left',
		source: bySpinWatch ? 'applied' : 'detected',
		scope: { type: 'system' },
		label: `${r.title}: ${entered ? 'in effect' : 'removed'}`,
		ref: `${r.id}:${entered ? 'entered' : 'left'}:${now}`,
	});
}

export function recordRemedyStatuses(
	db: Database,
	observed: Observed,
	now: number,
	maxObservationGapSeconds: number,
	remedies: Remedy[] = REMEDIES,
) {
	const stored = readRemedyStatuses(db);
	const managed = listRemedyManagedIds(db);
	const version = getConfig(db)[TRUENAS_VERSION_KEY];
	for (const r of remedies) {
		const previous = stored.get(r.id);
		let history = previous?.history ?? EMPTY_HISTORY;
		// A recovery and a second reload may both have happened while observation stopped.
		if (previous && now - previous.checkedAt > maxObservationGapSeconds) {
			history = { ...history, loadedSeenAt: null };
		}
		const targeted = versionGate(r.targets, version) === 'targeted';
		const s = r.status({ ...observed, now, history, targeted, managed: managed.get(r.id) });
		recordRemedyMarker(db, r, history, s, now, managed.has(r.id));
		writeRemedyStatus(
			db,
			r.id,
			{ state: s.state, summary: s.summary, facts: s.facts, in_effect: s.inEffect, confirmed: s.complete },
			nextHistory(history, s, now),
			now,
		);
	}
}

export class RemedyStatusSync {
	private tagged: { entries: TaggedEntries; at: number } | null = null;
	private askedAt = Number.NEGATIVE_INFINITY;
	private latch: FailureLatch;

	constructor(
		private db: Database,
		private probe: Pick<ProbeClient, 'taggedEntries'>,
		log: Logger,
		private signal?: AbortSignal,
		private remedies: Remedy[] = REMEDIES,
	) {
		this.latch = failureLatch(log, {
			failing: 'probe /platform/tagged failed; remedy status reads entries as unknown',
			recovered: 'probe /platform/tagged answering again',
		});
	}

	// The kill switch stops the reads too: a hidden section asks the NAS nothing.
	async tick(info: ProbeInfo, now: number, platformDisabled: boolean, maxObservationGapSeconds: number): Promise<void> {
		// Re-enabling either switch asks at once rather than after the remaining interval.
		if (!systemChangesEnabled(getConfig(this.db))) {
			this.askedAt = Number.NEGATIVE_INFINITY;
			return;
		}
		if (platformDisabled) {
			this.tagged = null;
			this.askedAt = Number.NEGATIVE_INFINITY;
		} else if (now - this.askedAt >= TAGGED_EVERY_SECONDS || this.entriesChangedSince()) await this.readTagged(now);

		const fresh = this.tagged && now - this.tagged.at <= TAGGED_STALE_SECONDS ? this.tagged.entries : null;
		recordRemedyStatuses(
			this.db,
			{
				drivetempLoaded: typeof info.drivetemp_loaded === 'boolean' ? info.drivetemp_loaded : null,
				initScripts: fresh?.initScripts ?? null,
				cronJobs: fresh?.cronJobs ?? null,
			},
			now,
			maxObservationGapSeconds,
			this.remedies,
		);
	}

	// An apply or undo just changed the entries; reading them on the next tick keeps
	// SpinWatch's own fresh entries from reading as drifted against a stale list.
	private entriesChangedSince(): boolean {
		const at = Number(getConfig(this.db)[ENTRIES_CHANGED_KEY]);
		return Number.isFinite(at) && at >= this.askedAt;
	}

	private async readTagged(now: number) {
		this.askedAt = now;
		try {
			const entries = readTaggedEntries(await this.probe.taggedEntries(REMEDY_TAG_PREFIX, this.signal));
			if (!entries) throw new Error('malformed /platform/tagged payload');
			this.tagged = { entries, at: now };
			// An unreadable release clears the stored one: a stale release would keep the version gate open.
			if (entries.version) upsertConfig(this.db, { [TRUENAS_VERSION_KEY]: entries.version });
			else deleteConfig(this.db, TRUENAS_VERSION_KEY);
			this.latch.ok();
		} catch (e) {
			if (this.signal?.aborted) return;
			// A probe predating the route can never answer: forget, do not wait out the staleness.
			if (e instanceof ProbeHttpError && e.status === 404) this.tagged = null;
			this.latch.fail(e);
		}
	}
}
