// SMB clients connected at wake detection (#239). See the
// `src/poller/loop/smb-sessions.ts` row in src/core/server/AGENTS.md.

import type { Database } from 'bun:sqlite';
import { insertWakeSmbSample, type SmbSample } from '../../db/queries/smbSessions';
import type { ProbeClient } from '../probe-client';
import { errString, type Logger } from '../../log';
import { unixSeconds } from './util';

// Never rejects, so a caller can start it before the wake is stored and attach
// the result afterwards without the sample ever gating the insert.
export function sampleSmbSessions(ctx: { probe: ProbeClient; signal: AbortSignal; log: Logger }): Promise<SmbSample> {
	return Promise.resolve()
		.then(() => ctx.probe.smbSessions(ctx.signal))
		.then(
			sessions => ({ sampledAt: unixSeconds(new Date()), sessions }),
			(e: unknown) => {
				if (!ctx.signal.aborted) {
					ctx.log.warn('probe /smb/sessions failed; wake recorded without SMB clients', { err: errString(e) });
				}
				return { sampledAt: unixSeconds(new Date()), error: errString(e) };
			},
		);
}

export async function attachSmbSample(
	db: Database,
	wakeEventId: number,
	sample: Promise<SmbSample>,
	log: Logger,
	sameDb: () => boolean = () => true,
): Promise<void> {
	try {
		const resolved = await sample;
		// After a restore the id may name an unrelated restored wake.
		if (sameDb()) insertWakeSmbSample(db, wakeEventId, resolved);
	} catch (e) {
		log.warn('storing SMB clients failed', { wakeEventId, err: errString(e) });
	}
}
