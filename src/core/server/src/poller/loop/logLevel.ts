import type { Database } from 'bun:sqlite';
import type { LogLevelName } from '@spinwatch/shared';
import type { ProbeClient, ProbeInfo } from '../probe-client';
import { getStoredLogLevel } from '../../db/queries/logLevels';
import { failureLatch, parseLogLevel, type FailureLatch, type Logger } from '../../log';

// Keeps the probe at the level Settings says (#400), the PlatformCredentialSync
// pattern. See the `poller/loop/logLevel.ts` row in src/core/server/CLAUDE.md.
export class ProbeLogLevelSync {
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
		// Nothing stored means the probe's own LOG_LEVEL, which it reports.
		const target = stored ?? parseLogLevel(info.log_level_boot);
		if (!target) return;
		const reported = parseLogLevel(info.log_level);
		if (reported === target) {
			this.latch.ok();
			return;
		}
		await this.push(target, reported, stored === null);
	}

	private async push(level: LogLevelName, reported: LogLevelName | null, toBoot: boolean): Promise<void> {
		try {
			await this.probe.setLogLevel(level, this.signal);
			this.latch.ok();
			this.log.info('set the probe log level', {
				to: level,
				was: reported,
				because: toBoot ? 'no level stored; restoring its LOG_LEVEL' : 'stored in Settings',
			});
		} catch (e) {
			if (this.signal.aborted) return;
			this.latch.fail(e, { to: level });
		}
	}
}
