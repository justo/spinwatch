import type { Database } from 'bun:sqlite';
import type { ManagedPreview, RemedyActionResult, RemedyId } from '@spinwatch/shared';
import { getConfig } from '../db';
import { getAdminAccount } from '../db/queries/adminAccount';
import { upsertConfig } from '../db/queries/config';
import { getPlatformCredential } from '../db/queries/platformCredential';
import { ENTRIES_CHANGED_KEY, getRemedyManaged, recordRemedyManaged } from '../db/queries/remedyManaged';
import { getRemedyWriteKey } from '../db/queries/remedyWriteKey';
import { errString, log } from '../log';
import type { ProbeClient, ProbeRemedyCredential } from '../poller/probe-client';
import { managedFacts, TRUENAS_VERSION_KEY } from '../remedies/context';
import { REMEDIES } from '../remedies/registry';
import type { Remedy } from '../remedies/types';
import { versionGate } from '../remedies/version';
import { managedBlocker } from '../remedies/view';
import { planFingerprint } from './fingerprint';

// The managed path (#430). See the `src/remedyActions/` row in src/core/server/CLAUDE.md.

export type RemedyProbe = Pick<ProbeClient, 'remedyAction' | 'validateRemedyCredential'>;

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

// The write key with the read credential's host: one NAS, so one address.
function credential(db: Database): ProbeRemedyCredential | null {
	const key = getRemedyWriteKey(db);
	return key ? lend(db, key) : null;
}

function lend(db: Database, key: { username: string; apiKey: string }): ProbeRemedyCredential | null {
	const platform = getPlatformCredential(db);
	if (!platform) return null;
	return {
		host: platform.host,
		username: key.username,
		api_key: key.apiKey,
		tls_skip_verify: platform.tlsSkipVerify,
		auth_mechanism: platform.mechanism,
	};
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
	body: Omit<Parameters<RemedyProbe['remedyAction']>[0], 'action' | 'credential'>,
	now: number,
): Promise<RemedyActionResult> {
	const cred = credential(db);
	if (!cred) return refused('unavailable', 'Needs SpinWatch connected to TrueNAS and a write key.');
	let res: RemedyActionResult;
	try {
		res = await probe.remedyAction({ action, credential: cred, ...body });
	} catch (e) {
		// No answer means no ids to record: what was created, if anything, the next
		// tagged read shows, and a second apply keeps it rather than duplicating it.
		res = refused('unreachable', `The probe did not answer: ${errString(e)}`);
	}
	// Only outcomes that changed something carry the ids that are ours now. Recording
	// any other (a drift refusal answers no ids) would forget entries that are still there.
	if (RECORDED_OUTCOMES.has(res.code)) {
		const prior = getRemedyManaged(db, r.id);
		recordRemedyManaged(
			db,
			r.id,
			{ initIds: res.init_ids, cronIds: res.cron_ids, plan: body.plan, fingerprint: body.plan_fingerprint },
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
	return send(
		db,
		probe,
		r,
		'apply',
		{ plan: preview.plan, plan_fingerprint: preview.fingerprint, recorded: recordedOf(db, r) },
		now,
	);
}

// Undo sends the plan stored at apply time, so a later change to the plan never
// changes which entries count as ours.
export async function undoManaged(
	db: Database,
	probe: RemedyProbe,
	r: Remedy,
	now: number,
): Promise<RemedyActionResult> {
	const stored = getRemedyManaged(db, r.id);
	if (!stored) return refused('unavailable', 'SpinWatch has no entries of its own to remove for this one.');
	return send(
		db,
		probe,
		r,
		'undo',
		{ plan: stored.plan, plan_fingerprint: stored.fingerprint, recorded: recordedOf(db, r) },
		now,
	);
}

function recordedOf(db: Database, r: Remedy) {
	const m = getRemedyManaged(db, r.id);
	return { init_ids: m?.initIds ?? [], cron_ids: m?.cronIds ?? [] };
}

export async function validateWriteKey(
	db: Database,
	probe: RemedyProbe,
	key: { username: string; apiKey: string },
): Promise<RemedyActionResult> {
	const cred = lend(db, key);
	if (!cred) return refused('unavailable', 'Connect SpinWatch to TrueNAS first (Settings › TrueNAS).');
	try {
		return await probe.validateRemedyCredential(cred);
	} catch (e) {
		return refused('unreachable', `The probe did not answer: ${errString(e)}`);
	}
}
