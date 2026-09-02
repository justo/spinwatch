import type { Database } from 'bun:sqlite';
import type { ProbePlatformSummary } from '../../poller/probe-client';
import { getPlatformCredentialInfo, type PlatformCredentialInfo } from './platformCredential';

// Read model for GET /api/platform (#242): what core has stored, and what the
// probe last reported doing with it. Nothing here can carry the API key —
// `PlatformCredentialInfo` omits it and the probe never returns it.
export type PlatformStatus = {
	// Null when no credential has been saved. That is the pre-setup state (#243),
	// not an error.
	credential: PlatformCredentialInfo | null;
	// The probe's own verdict, as the poll loop last stamped it. Null when the
	// loop has not ticked yet or the probe predates the transport (#230) — the UI
	// must read that as "unknown", not as a failure.
	probe: ProbePlatformSummary | null;
};

export function getPlatformStatus(db: Database): PlatformStatus {
	return {
		credential: getPlatformCredentialInfo(db),
		probe: readProbeSummary(db),
	};
}

function readProbeSummary(db: Database): ProbePlatformSummary | null {
	const row = db.prepare("SELECT value FROM config WHERE key='probe_platform'").get() as { value: string } | null;
	if (!row?.value) return null;
	try {
		const parsed = JSON.parse(row.value) as ProbePlatformSummary;
		// `state` is what every consumer branches on; without it the row is noise.
		if (typeof parsed?.state !== 'string') return null;
		// The row is whatever some probe build wrote, not a checked shape, and the
		// UI has no error boundary above this card (#254) — a missing list would
		// take the page down on `.map`.
		return { ...parsed, capabilities: Array.isArray(parsed.capabilities) ? parsed.capabilities : [] };
	} catch {
		return null;
	}
}
