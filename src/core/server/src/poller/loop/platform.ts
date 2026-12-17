import type { Database } from 'bun:sqlite';
import type { ProbeClient, ProbeInfo, ProbePlatformSummary } from '../probe-client';
import { getPlatformCredential, type PlatformCredential } from '../../db/queries/platformCredential';
import { upsertConfig } from '../../db/queries/config';
import { REMEDY_HOST_ADMIN_KEY, remedyHostAdminValue } from '../../db/queries/remedyTarget';
import { errString, failureLatch, type FailureLatch, type Logger } from '../../log';

/**
 * Keeps the probe holding the TrueNAS credential core stores (#242), and
 * persists the probe's platform verdict for the read model.
 *
 * The probe owns the middleware client but not the key: the key is entered in
 * core's UI, so core stores it and replays it over `PUT /platform/credential`.
 * A probe restart drops back to whatever its environment gave it, which is why
 * this runs every tick rather than once at startup.
 *
 * See the `poller/loop/platform.ts` row in src/core/server/AGENTS.md for the
 * push rule and what it deliberately does not react to.
 */
export class PlatformCredentialSync {
	// Revision of the credential last accepted by the probe. Null until a push
	// succeeds — including after a core restart, which is what makes the first
	// tick re-install the key.
	private pushedRevision: number | null = null;
	private warnedNoTransport = false;
	private pushLatch: FailureLatch;

	constructor(
		private db: Database,
		private probe: ProbeClient,
		private log: Logger,
		private signal: AbortSignal,
	) {
		this.pushLatch = failureLatch(log, {
			failing: 'could not install the platform credential on the probe',
			recovered: 'probe accepted the platform credential again',
		});
	}

	async reconcile(info: ProbeInfo): Promise<void> {
		try {
			this.stampSummary(info);
		} catch (e) {
			this.log.warn('failed to stamp platform status', { err: errString(e) });
		}

		let stored: PlatformCredential | null;
		try {
			stored = getPlatformCredential(this.db);
		} catch (e) {
			this.log.warn('failed to read the stored platform credential', { err: errString(e) });
			return;
		}
		if (!stored) {
			// A forget resets the latch: revisions restart at 1 on the next save, so
			// a remembered one can equal the new credential's and suppress its push
			// — leaving a probe that missed the DELETE on the key just forgotten.
			this.pushedRevision = null;
			return;
		}

		// No platform block at all means a probe predating #230 — there is no
		// route to push to, and that is a deployment mismatch, not a transient.
		if (!info.platform) {
			if (!this.warnedNoTransport) {
				this.warnedNoTransport = true;
				this.log.warn('a platform credential is stored but this probe has no middleware transport');
			}
			return;
		}
		this.warnedNoTransport = false;

		if (this.shouldPush(stored, info.platform)) {
			await this.push(stored);
			return;
		}
		// The probe held this revision before this tick's /info, so a save made while it was
		// down still lands. A probe restarted on its env key is the push rule's residual case.
		const privilege = info.platform.privilege;
		if (info.platform.state === 'connected' && privilege) {
			upsertConfig(this.db, { [REMEDY_HOST_ADMIN_KEY]: remedyHostAdminValue(stored.revision, privilege.full_admin) });
		}
	}

	// Never on `unreachable`/`unauthenticated`: re-sending the same key restarts
	// the probe's connection attempt and tramples its backoff.
	private shouldPush(stored: PlatformCredential, platform: ProbePlatformSummary): boolean {
		if (stored.revision !== this.pushedRevision) return true;
		return !platform.key_configured;
	}

	private async push(stored: PlatformCredential): Promise<void> {
		try {
			await this.probe.putPlatformCredential(
				{
					host: stored.host,
					username: stored.username,
					api_key: stored.apiKey,
					tls_skip_verify: stored.tlsSkipVerify,
					auth_mechanism: stored.mechanism,
				},
				this.signal,
			);
			this.pushedRevision = stored.revision;
			this.pushLatch.ok();
			// Host and username only. The key is the one field that never reaches a
			// log line, here or anywhere else.
			this.log.info('installed the platform credential on the probe', {
				host: stored.host,
				username: stored.username,
			});
		} catch (e) {
			if (this.signal.aborted) return;
			// The revision is deliberately not advanced, so the next tick retries.
			this.pushLatch.fail(e);
		}
	}

	// Mirrors stampPlacement: a probe that cannot report this must not leave a
	// stale verdict standing, so an absent block deletes the key rather than
	// keeping the last one.
	private stampSummary(info: ProbeInfo): void {
		if (info.platform) {
			upsertConfig(this.db, { probe_platform: JSON.stringify(info.platform) });
		} else {
			this.db.prepare("DELETE FROM config WHERE key = 'probe_platform'").run();
		}
	}
}
