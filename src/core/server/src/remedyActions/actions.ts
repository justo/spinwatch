import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { systemChangesEnabled, type ManagedPreview, type RemedyActionResult, type RemedyId } from '@spinwatch/shared';
import { getConfig } from '../db';
import { getAdminAccount } from '../db/queries/adminAccount';
import { upsertConfig } from '../db/queries/config';
import { getPlatformCredential, type PlatformCredential } from '../db/queries/platformCredential';
import { ENTRIES_CHANGED_KEY, getRemedyManaged, recordRemedyManaged } from '../db/queries/remedyManaged';
import { getRemedyWriteKey, saveRemedyWriteKey } from '../db/queries/remedyWriteKey';
import {
	REMEDY_HOST_ADMIN_KEY,
	REMEDY_HOST_ID_KEY,
	REMEDY_HOST_REVISION_KEY,
	remedyHostAdminValue,
} from '../db/queries/remedyTarget';
import { errString, log } from '../log';
import type { ProbeClient, ProbeRemedyCredential } from '../poller/probe-client';
import { managedFacts, TRUENAS_VERSION_KEY } from '../remedies/context';
import { REMEDIES } from '../remedies/registry';
import type { Remedy } from '../remedies/types';
import { versionGate } from '../remedies/version';
import { managedBlocker, NEEDS_ADMIN_KEY } from '../remedies/policy';
import { planFingerprint } from './fingerprint';

// The managed path (#430). See the `src/remedyActions/` row in src/core/server/AGENTS.md.

export type RemedyProbe = Pick<ProbeClient, 'remedyAction' | 'validateRemedyCredential' | 'validatePlatformCredential'>;

const EMPTY = { init_ids: [], cron_ids: [], created: [], kept: [], deleted: [], refused: [], runs: [] };
export const refused = (code: RemedyActionResult['code'], message: string): RemedyActionResult => ({
	ok: false,
	code,
	message,
	...EMPTY,
});

const RECORDED_OUTCOMES = new Set<RemedyActionResult['code']>(['ok', 'partial', 'run_failed', 'undo_incomplete']);

export const findRemedy = (id: string): Remedy | undefined => REMEDIES.find(r => r.id === id);

export function previewManaged(r: Remedy): ManagedPreview | null {
	const plan = r.managedPlan?.();
	return plan ? { plan, fingerprint: planFingerprint(plan) } : null;
}

function lend(platform: PlatformCredential, key: { username: string; apiKey: string }): ProbeRemedyCredential {
	return {
		host: platform.host,
		username: key.username,
		api_key: key.apiKey,
		tls_skip_verify: platform.tlsSkipVerify,
		auth_mechanism: platform.mechanism,
	};
}

// Revisions restart at 1 when a connection is forgotten and replaced during a probe call.
function stillCurrent(db: Database, platform: PlatformCredential): boolean {
	return isDeepStrictEqual(getPlatformCredential(db), platform);
}

// Identify the destination before sending any stored write key.
async function readTarget(db: Database, probe: Pick<RemedyProbe, 'validatePlatformCredential'>) {
	const platform = getPlatformCredential(db);
	if (!platform) throw new Error('Connect SpinWatch to TrueNAS first (Settings › TrueNAS).');
	const identity = await probe.validatePlatformCredential(lend(platform, platform));
	const hostId = identity.host_id?.trim().toLowerCase();
	if (!identity.ok || !hostId || !/^[0-9a-f]+$/.test(hostId)) {
		throw new Error('Could not verify this NAS using system.host_id. Check the connection key and probe version.');
	}
	return {
		platform,
		hostId,
		version: identity.version?.trim() || null,
		fullAdmin: identity.privilege?.full_admin === true,
	};
}

const CONNECTION_CHANGED = 'The TrueNAS connection changed during validation. Try again.';

function confirmTarget(db: Database, { platform, hostId, fullAdmin }: Awaited<ReturnType<typeof readTarget>>) {
	if (!stillCurrent(db, platform)) return false;
	upsertConfig(db, {
		[REMEDY_HOST_ID_KEY]: hostId,
		[REMEDY_HOST_ADMIN_KEY]: remedyHostAdminValue(platform.revision, fullAdmin),
		[REMEDY_HOST_REVISION_KEY]: String(platform.revision),
	});
	return true;
}

function audit(db: Database, action: string, id: RemedyId, res: RemedyActionResult) {
	const fields = {
		actor: getAdminAccount(db)?.username ?? null,
		action,
		remedy: id,
		code: res.code,
		init_ids: res.init_ids,
		cron_ids: res.cron_ids,
		created: res.created.length,
		deleted: res.deleted.length,
		refused: res.refused.length,
	};
	if (res.ok) log.info('remedy action', fields);
	else log.warn('remedy action failed', { ...fields, message: res.message });
}

type Refusal = { refused: string };

// Which key writes, decided on the live answer: an admin connection key writes
// itself; otherwise the separate write key does, on the NAS it was stored for.
export async function openWriteAccess(db: Database, probe: Pick<RemedyProbe, 'validatePlatformCredential'>) {
	let target: Awaited<ReturnType<typeof readTarget>>;
	try {
		target = await readTarget(db, probe);
	} catch (e) {
		return { refused: errString(e) } satisfies Refusal;
	}
	const no = (refused: string): Refusal => ({ refused });
	if (!confirmTarget(db, target)) return no(CONNECTION_CHANGED);
	const key = target.fullAdmin ? { ...target.platform, hostId: target.hostId } : getRemedyWriteKey(db);
	if (!key) return no(NEEDS_ADMIN_KEY);
	if (!key.hostId) return no('Re-enter the write key to bind it to this NAS.');
	if (key.hostId !== target.hostId) {
		return no('The stored write key belongs to a different NAS. Delete it and enter a key for this NAS.');
	}
	return { target, credential: lend(target.platform, key) };
}

async function send(
	db: Database,
	probe: RemedyProbe,
	r: Remedy,
	action: 'apply' | 'undo',
	body: Omit<Parameters<RemedyProbe['remedyAction']>[0], 'action' | 'credential' | 'recorded'> | null,
	now: number,
): Promise<RemedyActionResult> {
	const access = await openWriteAccess(db, probe);
	if ('refused' in access) return refused('unavailable', access.refused);
	const { target, credential } = access;
	if (action === 'apply') {
		const facts = { ...managedFacts(db), platformAdmin: target.fullAdmin };
		const blocker = managedBlocker(r, versionGate(r.targets, target.version), target.version, facts);
		if (blocker) return refused('unavailable', blocker);
	}
	if (action === 'apply' && !systemChangesEnabled(getConfig(db))) {
		return refused('unavailable', 'Patches are switched off.');
	}
	const prior = getRemedyManaged(db, r.id, target.hostId);
	const recorded = { init_ids: prior?.initIds ?? [], cron_ids: prior?.cronIds ?? [] };
	if (action === 'undo') {
		if (!prior) return refused('unavailable', 'SpinWatch has no entries of its own recorded for this NAS.');
		body = {
			plan: prior.plan,
			plan_fingerprint: prior.fingerprint,
		};
	} else {
		if (!body) return refused('invalid', 'No managed plan was supplied.');
	}
	let res: RemedyActionResult;
	try {
		res = await probe.remedyAction({ action, credential, ...body, recorded });
	} catch (e) {
		// No answer means no ids to record: what was created, if anything, the next
		// tagged read shows, and a second apply keeps it rather than duplicating it.
		res = refused('unreachable', `The probe did not answer: ${errString(e)}`);
	}
	// Only outcomes that changed something carry the ids that are ours now. Recording
	// any other (a drift refusal answers no ids) would forget entries that are still there.
	if (RECORDED_OUTCOMES.has(res.code)) {
		recordRemedyManaged(
			db,
			r.id,
			{
				hostId: target.hostId,
				initIds: res.init_ids,
				cronIds: res.cron_ids,
				plan: body.plan,
				fingerprint: body.plan_fingerprint,
			},
			action === 'apply' ? now : (prior?.appliedAt ?? now),
		);
		upsertConfig(db, { [ENTRIES_CHANGED_KEY]: String(now) });
	}
	audit(db, action, r.id, res);
	return res;
}

export async function applyManaged(
	db: Database,
	probe: RemedyProbe,
	r: Remedy,
	confirmedFingerprint: string,
	now: number,
): Promise<RemedyActionResult> {
	const preview = previewManaged(r);
	const nas = getConfig(db)[TRUENAS_VERSION_KEY] || null;
	// Which key writes is decided in `send`, on the live answer.
	const blocker = managedBlocker(r, versionGate(r.targets, nas), nas, { ...managedFacts(db), platformAdmin: true });
	if (!preview || blocker) return refused('unavailable', blocker ?? 'Not manageable.');
	if (preview.fingerprint !== confirmedFingerprint) {
		return refused('fingerprint_mismatch', 'The plan changed since you previewed it. Preview it again.');
	}
	return send(db, probe, r, 'apply', { plan: preview.plan, plan_fingerprint: preview.fingerprint }, now);
}

// Undo sends the plan stored at apply time, so a later change to the plan never
// changes which entries count as ours.
export async function undoManaged(
	db: Database,
	probe: RemedyProbe,
	r: Remedy,
	now: number,
): Promise<RemedyActionResult> {
	return send(db, probe, r, 'undo', null, now);
}

export async function saveValidatedWriteKey(
	db: Database,
	probe: RemedyProbe,
	key: { username: string; apiKey: string },
	now: number,
): Promise<RemedyActionResult> {
	try {
		const target = await readTarget(db, probe);
		if (!confirmTarget(db, target)) return refused('unavailable', CONNECTION_CHANGED);
		const result = await probe.validateRemedyCredential(lend(target.platform, key));
		if (!result.ok) return result;
		if (!systemChangesEnabled(getConfig(db))) return refused('unavailable', 'Patches are switched off.');
		if (!stillCurrent(db, target.platform)) return refused('unavailable', CONNECTION_CHANGED);
		saveRemedyWriteKey(db, { ...key, hostId: target.hostId }, now);
		return result;
	} catch (e) {
		return refused('unreachable', `The probe did not answer: ${errString(e)}`);
	}
}
