import type { Database } from 'bun:sqlite';
import type { EnhancedTracingEffective, EnhancedTracingSetting } from '@spinwatch/shared';
import { getRequestedTracing, setRequestedTracing } from './db/queries/enhancedTracing';
import { failureLatch, log, type Logger } from './log';
import { ProbeHttpError, type ProbeClient, type ProbeInfo } from './poller/probe-client';

export class EnhancedTracingSync {
	private readonly latch;
	private pending: Promise<unknown> = Promise.resolve();
	private missingRoute = false;

	constructor(
		private db: Database,
		private probe?: ProbeClient | null,
		logger: Logger = log,
	) {
		this.latch = failureLatch(logger, {
			failing: 'could not set enhanced tracing on the probe',
			recovered: 'probe accepted the enhanced tracing setting',
		});
	}

	async read(): Promise<EnhancedTracingSetting> {
		let effective: EnhancedTracingEffective | null = null;
		if (this.probe) {
			const info = await this.probe.info().catch(() => null);
			if (info) {
				const tracing = info.enhanced_tracing;
				effective = tracing
					? { state: tracing.state, since_ms: tracing.since_ms, reason: tracing.reason }
					: { state: 'unsupported', since_ms: null };
			}
		}
		return { requested: getRequestedTracing(this.db), effective };
	}

	async save(enabled: boolean | null): Promise<EnhancedTracingSetting> {
		setRequestedTracing(this.db, enabled);
		await this.serial(async () => this.push(getRequestedTracing(this.db)));
		return this.read();
	}

	async reconcile(info: ProbeInfo, signal?: AbortSignal): Promise<void> {
		await this.serial(async () => {
			if (signal?.aborted) return;
			const reported = info.enhanced_tracing;
			if (reported) this.missingRoute = false;
			const target = getRequestedTracing(this.db);
			if ((reported?.requested ?? false) === target) {
				this.latch.ok();
				return;
			}
			await this.push(target, signal);
		});
	}

	private serial(operation: () => Promise<void>): Promise<void> {
		const next = this.pending.then(operation);
		this.pending = next.catch(() => {});
		return next;
	}

	private async push(enabled: boolean, signal?: AbortSignal): Promise<void> {
		if (!this.probe || this.missingRoute || signal?.aborted) return;
		try {
			await this.probe.setEnhancedTracing(enabled, signal);
			this.latch.ok();
		} catch (err) {
			if (signal?.aborted) return;
			if (err instanceof ProbeHttpError && err.status === 404) {
				this.missingRoute = true;
				this.latch.ok();
				return;
			}
			this.latch.fail(err, { enabled });
		}
	}
}
