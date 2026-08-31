import type { Database } from 'bun:sqlite';
import type { ProbeInfo, CompatCheck, ProbeClient } from '../probe-client';
import { upsertConfig } from '../../db/queries/config';
import { errString, type Logger } from './util';

// How long a fetched preflight report is trusted before being re-fetched. The
// report cannot change without a probe restart, and a restart normally shows up
// as a changed verdict — this is only the self-heal for a host that changed
// while the verdict stayed the same.
const COMPAT_REFRESH_MS = 10 * 60 * 1_000;

/**
 * Tracks the probe's preflight verdict across ticks.
 *
 * The check list comes from /diagnostics, a *startup snapshot* on the probe
 * that cannot change until it restarts — so fetching it every tick would be
 * pure waste. It is fetched when the verdict changes (what a restart against a
 * changed host looks like), when nothing is stored yet, or after
 * COMPAT_REFRESH_MS.
 *
 * The four latches exist so a probe stuck in one state logs once rather than
 * once per tick, and each clears on recovery so a later relapse is logged again.
 */
export class CompatTracker {
	private signature: string | null = null;
	private fetchedAt = 0;
	private warnedDiagnosticMode = false;
	private warnedDiagnosticsFetch = false;

	// False only in diagnostic mode. The heartbeat reads this to decide whether
	// to claim coverage.
	recording = true;

	constructor(
		private db: Database,
		private probe: ProbeClient,
		private log: Logger,
		private signal: AbortSignal,
	) {}

	/** Persists the verdict and reports whether the tick should continue into
	 *  the functional endpoints. */
	async record(info: ProbeInfo): Promise<boolean> {
		try {
			// A probe predating #33 sends no compat block. That is "no verdict",
			// not "failing" — clear the keys so no rule fires and no stale
			// diagnostics view lingers after a downgrade.
			if (!info.compat) {
				this.db.prepare(`DELETE FROM config WHERE key IN ('probe_compat_ok', 'probe_compat_checks')`).run();
				this.warnedDiagnosticMode = false;
				this.signature = null;
				this.recording = true;
				return true;
			}

			const ok = info.compat.ok;
			upsertConfig(this.db, { probe_compat_ok: ok ? '1' : '0' });
			this.recording = ok;

			const signature = `${ok}:${info.compat.warn ?? false}`;
			const stale = Date.now() - this.fetchedAt > COMPAT_REFRESH_MS;
			if (signature !== this.signature || this.storedChecks() === undefined || stale) {
				await this.refreshChecks(signature, ok);
			}

			if (ok) this.warnedDiagnosticMode = false;
			return ok;
		} catch (e) {
			this.log.warn('failed to record probe compat state', { err: errString(e) });
			// Unknown state: don't block the tick on a bookkeeping failure. Since
			// we go on to poll and record, claim coverage to match — leaving this
			// false would gap the timeline over a window we did observe.
			this.recording = true;
			return true;
		}
	}

	private async refreshChecks(signature: string, ok: boolean): Promise<void> {
		let checks: CompatCheck[] = [];
		let fetched = false;
		try {
			checks = (await this.probe.diagnostics(this.signal)).checks ?? [];
			fetched = true;
		} catch (e) {
			// Keep the verdict even without the detail — "something core is broken"
			// is still the right thing to alert on and render. A failing fetch
			// deliberately does not advance the signature, so it retries every
			// tick; the latch is what stops a probe that never serves /diagnostics
			// (an older one, or a bad API key) warning forever at poll cadence.
			if (!this.signal.aborted && !this.warnedDiagnosticsFetch) {
				this.warnedDiagnosticsFetch = true;
				this.log.warn('probe /diagnostics failed; compat detail unavailable', { err: errString(e) });
			}
		}

		if (fetched) {
			upsertConfig(this.db, { probe_compat_checks: JSON.stringify(checks) });
			this.signature = signature;
			this.fetchedAt = Date.now();
			this.warnedDiagnosticsFetch = false;
		} else if (this.storedChecks() === undefined) {
			// Nothing stored and nothing fetched: record an empty list so the read
			// model can tell "no detail" from "never asked".
			upsertConfig(this.db, { probe_compat_checks: '[]' });
		}

		if (!ok && !this.warnedDiagnosticMode) {
			this.warnedDiagnosticMode = true;
			this.log.error('probe is in diagnostic mode; drive polling is suspended', {
				failed: checks.filter(c => c.status === 'fail').map(c => c.name),
			});
		}
	}

	private storedChecks(): string | undefined {
		return (
			this.db.prepare(`SELECT value FROM config WHERE key='probe_compat_checks'`).get() as
				| { value: string }
				| undefined
		)?.value;
	}
}
