import type { Database } from 'bun:sqlite';
import { systemChangesEnabled } from '@spinwatch/shared';
import { getConfig } from '../../db';
import { upsertConfig } from '../../db/queries/config';
import { readRemedyStatuses, writeRemedyStatus } from '../../db/queries/remedyStatus';
import { failureLatch, type FailureLatch, type Logger } from '../../log';
import { TRUENAS_VERSION_KEY } from '../../remedies/context';
import { readTaggedEntries, type TaggedEntries } from '../../remedies/facts';
import { EMPTY_HISTORY, nextHistory } from '../../remedies/history';
import { REMEDIES } from '../../remedies/registry';
import { REMEDY_TAG_PREFIX } from '../../remedies/tag';
import type { Remedy, RemedyFacts } from '../../remedies/types';
import { ProbeHttpError, type ProbeClient, type ProbeInfo } from '../probe-client';

// See the `poller/loop/remedy-status.ts` row in src/core/server/CLAUDE.md.

// Entries are configuration, so a middleware read every 5 min is plenty; one
// older than three of those is no longer an answer.
export const TAGGED_EVERY_SECONDS = 300;
export const TAGGED_STALE_SECONDS = 900;

export type Observed = Pick<RemedyFacts, 'drivetempLoaded' | 'initScripts' | 'cronJobs'>;

// Read-only: it records what it sees and never changes the NAS, whatever the verdict.
export function recordRemedyStatuses(db: Database, observed: Observed, now: number, remedies: Remedy[] = REMEDIES) {
	const stored = readRemedyStatuses(db);
	for (const r of remedies) {
		const history = stored.get(r.id)?.history ?? EMPTY_HISTORY;
		const s = r.status({ ...observed, now, history });
		writeRemedyStatus(
			db,
			r.id,
			{ state: s.state, summary: s.summary, facts: s.facts },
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
	async tick(info: ProbeInfo, now: number, platformDisabled: boolean): Promise<void> {
		if (!systemChangesEnabled(getConfig(this.db))) return;
		if (platformDisabled) this.tagged = null;
		else if (now - this.askedAt >= TAGGED_EVERY_SECONDS) await this.readTagged(now);

		const fresh = this.tagged && now - this.tagged.at <= TAGGED_STALE_SECONDS ? this.tagged.entries : null;
		recordRemedyStatuses(
			this.db,
			{
				drivetempLoaded: typeof info.drivetemp_loaded === 'boolean' ? info.drivetemp_loaded : null,
				initScripts: fresh?.initScripts ?? null,
				cronJobs: fresh?.cronJobs ?? null,
			},
			now,
			this.remedies,
		);
	}

	private async readTagged(now: number) {
		this.askedAt = now;
		try {
			const entries = readTaggedEntries(await this.probe.taggedEntries(REMEDY_TAG_PREFIX, this.signal));
			if (!entries) throw new Error('malformed /platform/tagged payload');
			this.tagged = { entries, at: now };
			if (entries.version) upsertConfig(this.db, { [TRUENAS_VERSION_KEY]: entries.version });
			this.latch.ok();
		} catch (e) {
			if (this.signal?.aborted) return;
			// A probe predating the route can never answer: forget, do not wait out the staleness.
			if (e instanceof ProbeHttpError && e.status === 404) this.tagged = null;
			this.latch.fail(e);
		}
	}
}
