import type { Database } from 'bun:sqlite';
import type { LogLevelName } from '@spinwatch/shared';
import type { ProbeClient, ProbeInfo } from '../probe-client';
import { getStoredLogLevel } from '../../db/queries/logLevels';
import { failureLatch, parseLogLevel, type FailureLatch, type Logger } from '../../log';

// Keeps the probe at the log level stored in Settings (#400), the
// PlatformCredentialSync pattern. See the `poller/loop/logLevel.ts` row in
// src/core/server/CLAUDE.md for the push rule.
export class ProbeLogLevelSync {
	// Only consulted for a probe that does not report its level.
	private pushed: LogLevelName | null = null;
	private latch: FailureLatch;

	constructor(
		private db: Database,
		private probe: ProbeClient,
		private log: Logger,
		private signal: AbortSignal,
	) {
		this.latch = failureLatch(log, {
			failing: 'could not set the probe log level',
			recovered: 'probe accepted its log level again',
		});
	}

	async reconcile(info: ProbeInfo): Promise<void> {
		let stored: LogLevelName | null;
		try {
			stored = getStoredLogLevel(this.db, 'probe');
		} catch (e) {
			this.log.warn('failed to read the stored probe log level', { err: e });
			return;
		}
		if (!stored) {
			this.pushed = null;
			return;
		}
		const reported = info.log_level === undefined ? undefined : parseLogLevel(info.log_level);
		if (reported === stored) {
			this.pushed = stored;
			return;
		}
		if (reported === undefined && this.pushed === stored) return;
		await this.push(stored, reported ?? null);
	}

	private async push(level: LogLevelName, reported: LogLevelName | null): Promise<void> {
		try {
			await this.probe.setLogLevel(level, this.signal);
			this.pushed = level;
			this.latch.ok();
			this.log.info('set the probe log level', { to: level, was: reported ?? 'unreported' });
		} catch (e) {
			if (this.signal.aborted) return;
			this.latch.fail(e, { to: level });
		}
	}
}
