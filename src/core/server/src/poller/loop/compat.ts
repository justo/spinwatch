import type { Database } from 'bun:sqlite';
import type { ProbeInfo, CompatCheck, ProbeClient } from '../probe-client';
import { upsertConfig } from '../../db/queries/config';
import { errString, type Logger } from '../../log';

// How long a fetched preflight report is trusted before being re-fetched. A
// change to the report normally shows up as a changed verdict — this is only the
// self-heal for a host that changed while the verdict stayed the same.
const COMPAT_REFRESH_MS = 10 * 60 * 1_000;

/**
 * Tracks the probe's preflight verdict across ticks.
 *
 * The check list comes from /diagnostics and changes rarely — on a probe
 * restart, or when discovery adds or withdraws `monitored_devices` (#231) — so
 * fetching it every tick would be pure waste. It is fetched when the verdict
 * changes (which both of those look like), when the platform state moves while
 * the verdict is failing, when nothing is stored yet, or after COMPAT_REFRESH_MS.
 *
 * The four latches exist so a probe stuck in one state logs once rather than
 * once per tick, and each clears on recovery so a later relapse is logged again.
 */
export class CompatTracker {
	private signature: string | null = null;
	private fetchedAt = 0;
	private warnedDiagnosticMode = false;
	private warnedDiagnosticsFetch = false;
	private notedDiscoveryPending = false;

	// False in diagnostic mode, and while the probe has not read pool membership
	// yet. The heartbeat reads this to decide whether to claim coverage.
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
				this.db
					.prepare(
						`DELETE FROM config WHERE key IN ('probe_compat_ok', 'probe_compat_checks', 'probe_discovery_pending')`,
					)
					.run();
				this.warnedDiagnosticMode = false;
				this.signature = null;
				this.recording = true;
				return true;
			}

			const ok = info.compat.ok;
			// Pending is not a fault: probe_incompatible must stay quiet, but nothing
			// is being recorded, so the rules that read recorded data stand down.
			const pending = ok && info.discovery?.pending === true;
			upsertConfig(this.db, { probe_compat_ok: ok ? '1' : '0', probe_discovery_pending: pending ? '1' : '0' });
			this.recording = ok && !pending;

			// While degraded the probe takes monitored_devices' remedy from the platform
			// state (#353), so a state change can reword the report under an unchanged verdict.
			const signature = `${ok}:${info.compat.warn ?? false}:${ok ? '' : (info.platform?.state ?? '')}`;
			const stale = Date.now() - this.fetchedAt > COMPAT_REFRESH_MS;
			if (signature !== this.signature || this.storedChecks() === undefined || stale) {
				await this.refreshChecks(signature, ok);
			}

			if (ok) this.warnedDiagnosticMode = false;
			if (pending && !this.notedDiscoveryPending) {
				this.log.info('probe has not read pool membership yet; drive polling waits for it');
			}
			this.notedDiscoveryPending = pending;
			return ok && !pending;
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
			this.db.prepare(`SELECT value FROM config WHERE key='probe_compat_checks'`).get() as { value: string } | undefined
		)?.value;
	}
}
