import type { Database } from 'bun:sqlite';
import { systemChangesEnabled, type ManagedPreview, type RemedyActionResult, type RemedyId } from '@spinwatch/shared';
import { getConfig } from '../db';
import { getAdminAccount } from '../db/queries/adminAccount';
import { upsertConfig } from '../db/queries/config';
import { getPlatformCredential, type PlatformCredential } from '../db/queries/platformCredential';
import { ENTRIES_CHANGED_KEY, getRemedyManaged, recordRemedyManaged } from '../db/queries/remedyManaged';
import { getRemedyWriteKey, saveRemedyWriteKey } from '../db/queries/remedyWriteKey';
import { REMEDY_HOST_ID_KEY, REMEDY_HOST_REVISION_KEY } from '../db/queries/remedyTarget';
import { errString, log } from '../log';
import type { ProbeClient, ProbeRemedyCredential } from '../poller/probe-client';
import { managedFacts, TRUENAS_VERSION_KEY } from '../remedies/context';
import { REMEDIES } from '../remedies/registry';
import type { Remedy } from '../remedies/types';
import { versionGate } from '../remedies/version';
import { managedBlocker, pausedMessage } from '../remedies/policy';
import { planFingerprint } from './fingerprint';

// The managed path (#430). See the `src/remedyActions/` row in src/core/server/CLAUDE.md.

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

// PLAIN puts the key itself on the wire, so the write key never follows a
// connection pinned to it: `auto` takes SCRAM wherever the NAS offers it.
function lendWriteKey(platform: PlatformCredential, key: { username: string; apiKey: string }): ProbeRemedyCredential {
	return { ...lend(platform, key), auth_mechanism: platform.mechanism === 'plain' ? 'auto' : platform.mechanism };
}

const UNENCRYPTED = /^\s*(ws|http):\/\//i;
const NEEDS_TLS = 'The write key is only sent over TLS. Change the TrueNAS address to wss:// (Settings › TrueNAS).';

// Identify the destination with its read key before sending any stored write key.
async function readTarget(db: Database, probe: RemedyProbe) {
	const platform = getPlatformCredential(db);
	if (!platform) throw new Error('Connect SpinWatch to TrueNAS first (Settings › TrueNAS).');
	const identity = await probe.validatePlatformCredential(lend(platform, platform));
	const hostId = identity.host_id?.trim().toLowerCase();
	if (!identity.ok || !hostId || !/^[0-9a-f]+$/.test(hostId)) {
		throw new Error('Could not verify this NAS using system.host_id. Check the read key and probe version.');
	}
	if (getPlatformCredential(db)?.revision !== platform.revision) {
		throw new Error('The TrueNAS connection changed during validation. Try again.');
	}
	upsertConfig(db, { [REMEDY_HOST_ID_KEY]: hostId, [REMEDY_HOST_REVISION_KEY]: String(platform.revision) });
	return { platform, hostId, version: identity.version?.trim() || null };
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

async function send(
	db: Database,
	probe: RemedyProbe,
	r: Remedy,
	action: 'apply' | 'undo',
	body: Omit<Parameters<RemedyProbe['remedyAction']>[0], 'action' | 'credential' | 'recorded'> | null,
	now: number,
): Promise<RemedyActionResult> {
	const key = getRemedyWriteKey(db);
	if (!key?.hostId) return refused('unavailable', 'Re-enter the write key to bind it to this NAS.');
	let target: Awaited<ReturnType<typeof readTarget>>;
	try {
		target = await readTarget(db, probe);
	} catch (e) {
		return refused('unavailable', errString(e));
	}
	// Compared with the address about to be dialled, not a second read of it (#489).
	if (key.address !== target.platform.host) return refused('unavailable', pausedMessage(key.address ?? ''));
	if (key.hostId !== target.hostId) {
		return refused(
			'unavailable',
			'The stored write key belongs to a different NAS. Delete it and enter a key for this NAS.',
		);
	}
	if (UNENCRYPTED.test(target.platform.host)) return refused('unavailable', NEEDS_TLS);
	if (action === 'apply') {
		const blocker = managedBlocker(r, versionGate(r.targets, target.version), target.version, managedFacts(db));
		if (blocker) return refused('unavailable', blocker);
	}
	const currentKey = getRemedyWriteKey(db);
	if (action === 'apply' && !systemChangesEnabled(getConfig(db))) {
		return refused('unavailable', 'System changes is switched off.');
	}
	if (
		currentKey?.apiKey !== key.apiKey ||
		currentKey.username !== key.username ||
		currentKey.hostId !== key.hostId ||
		currentKey.address !== key.address
	) {
		return refused('unavailable', 'The write key changed during validation. Try again.');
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
		res = await probe.remedyAction({ action, credential: lendWriteKey(target.platform, key), ...body, recorded });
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
	const blocker = managedBlocker(r, versionGate(r.targets, nas), nas, managedFacts(db));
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
		if (UNENCRYPTED.test(target.platform.host)) return refused('unavailable', NEEDS_TLS);
		const result = await probe.validateRemedyCredential(lendWriteKey(target.platform, key));
		if (!result.ok) return result;
		if (!systemChangesEnabled(getConfig(db))) return refused('unavailable', 'System changes is switched off.');
		if (getPlatformCredential(db)?.revision !== target.platform.revision) {
			return refused('unavailable', 'The TrueNAS connection changed during validation. Try again.');
		}
		saveRemedyWriteKey(db, { ...key, hostId: target.hostId, address: target.platform.host }, now);
		return result;
	} catch (e) {
		return refused('unreachable', `The probe did not answer: ${errString(e)}`);
	}
}
