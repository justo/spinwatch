import type { Database } from 'bun:sqlite';

// One host-dependency check from the probe's startup preflight (#33), as the
// poll loop persisted it from GET /diagnostics.
export type CompatCheck = {
	name: string;
	required: string;
	found: string;
	status: 'ok' | 'warn' | 'fail';
	detail: string;
};

export type ProbeCompat = {
	// null when the probe has never reported a verdict — either the loop hasn't
	// completed a tick yet, or the probe predates #33. The UI must treat that as
	// "unknown" and change nothing, not as a failure.
	ok: boolean | null;
	checks: CompatCheck[];
};

// getProbeCompat reads the probe's last preflight verdict.
//
// ok === false means the probe is in diagnostic mode: it is up and answering
// /health, but its functional endpoints return 503 and nothing is being
// recorded. That is the case the dashboard suppresses itself for — rendering an
// empty chart there is exactly the ambiguity this feature removes.
export function getProbeCompat(db: Database): ProbeCompat {
	const okRow = db.prepare("SELECT value FROM config WHERE key='probe_compat_ok'").get() as {
		value: string;
	} | null;
	if (!okRow) return { ok: null, checks: [] };

	const checksRow = db.prepare("SELECT value FROM config WHERE key='probe_compat_checks'").get() as {
		value: string;
	} | null;

	let checks: CompatCheck[] = [];
	if (checksRow?.value) {
		try {
			const parsed = JSON.parse(checksRow.value);
			if (Array.isArray(parsed)) checks = parsed as CompatCheck[];
		} catch {
			// A corrupt value must not blank the verdict — "something is wrong"
			// is still worth showing even without the detail.
		}
	}

	return { ok: okRow.value === '1', checks };
}
