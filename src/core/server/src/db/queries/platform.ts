import type { Database } from 'bun:sqlite';
import type { ProbeClient, ProbePlatformSummary } from '../../poller/probe-client';
import { getPlatformCredentialInfo, type PlatformCredentialInfo } from './platformCredential';

// Read model for GET /api/platform (#242): what core has stored, and what the
// probe is doing with it. Nothing here can carry the API key —
// `PlatformCredentialInfo` omits it and the probe never returns it.
export type PlatformStatus = {
	// Null when no credential has been saved. That is the pre-setup state (#243),
	// not an error.
	credential: PlatformCredentialInfo | null;
	// Null when nothing has reported yet or the probe predates the transport
	// (#230) — the UI must read that as "unknown", not as a failure.
	probe: ProbePlatformSummary | null;
};

// Asks the probe directly rather than reading the poll loop's stamp, which is
// only as fresh as the last tick — up to a poll interval old. A save installs
// the key in about a second, so a stamped read shows the operator the verdict
// from *before* their save and looks like it did nothing (#243).
export async function getPlatformStatus(db: Database, probe?: ProbeClient | null): Promise<PlatformStatus> {
	return {
		credential: getPlatformCredentialInfo(db),
		probe: (await liveProbeSummary(probe)) ?? readProbeSummary(db),
	};
}

async function liveProbeSummary(probe?: ProbeClient | null): Promise<ProbePlatformSummary | null> {
	if (!probe) return null;
	try {
		return normalize((await probe.info()).platform ?? null);
	} catch {
		// The stamped row is the fallback: a probe that cannot answer right now
		// has not necessarily changed its verdict.
		return null;
	}
}

function readProbeSummary(db: Database): ProbePlatformSummary | null {
	const row = db.prepare("SELECT value FROM config WHERE key='probe_platform'").get() as { value: string } | null;
	if (!row?.value) return null;
	try {
		return normalize(JSON.parse(row.value) as ProbePlatformSummary);
	} catch {
		return null;
	}
}

function normalize(parsed: ProbePlatformSummary | null): ProbePlatformSummary | null {
	// `state` is what every consumer branches on; without it the row is noise.
	if (typeof parsed?.state !== 'string') return null;
	// The UI has no error boundary above this card (#254), so a missing list
	// would take the page down on `.map`.
	return { ...parsed, capabilities: Array.isArray(parsed.capabilities) ? parsed.capabilities : [] };
}
