import type { Database } from 'bun:sqlite';
import {
	DRIVE_SETTINGS_FIELDS,
	type DriveSettings,
	type DriveSettingsChange,
	type DriveSettingsList,
	type DriveSettingsLock,
	type DriveSettingsResult,
	systemChangesEnabled,
} from '@spinwatch/shared';
import { getConfig } from '../db';
import { getAdminAccount } from '../db/queries/adminAccount';
import { listActiveDisks } from '../db/queries/disks';
import { getPlatformCredentialInfo } from '../db/queries/platformCredential';
import { getRemedyWriteKeyInfo } from '../db/queries/remedyWriteKey';
import { platformKeyIsAdmin } from '../db/queries/remedyTarget';
import { errString, log } from '../log';
import { type ProbeClient, ProbeHttpError } from '../poller/probe-client';
import { openWriteAccess } from './actions';

// The Drives page's settings table. See the `src/remedyActions/` row in src/core/server/AGENTS.md.

export type DriveSettingsProbe = Pick<
	ProbeClient,
	'diskSettings' | 'updateDiskSettings' | 'validatePlatformCredential'
>;

export const failed = (code: string, message: string): DriveSettingsResult => ({ ok: false, code, message, disks: [] });

function locked(db: Database): DriveSettingsLock | null {
	if (!getPlatformCredentialInfo(db)) {
		return { reason: 'To edit these, connect SpinWatch to TrueNAS in Settings.', path: '/settings' };
	}
	if (platformKeyIsAdmin(db) || getRemedyWriteKeyInfo(db).configured) return null;
	// The key form is on System Patches, which is hidden while that switch is off.
	if (!systemChangesEnabled(getConfig(db))) {
		return {
			reason:
				'To edit these, turn on Show System Patches in Settings, then add a Full Admin TrueNAS key on System Patches.',
			path: '/settings',
		};
	}
	return { reason: 'To edit these, add a Full Admin TrueNAS key on System Patches.', path: '/changes' };
}

// Only drives SpinWatch monitors. After a swap sdX can name another drive for a
// poll, so a row whose serials disagree is left out until they match.
export async function readDriveSettings(db: Database, probe: DriveSettingsProbe): Promise<DriveSettingsList> {
	const saved = new Map((await probe.diskSettings()).map(d => [`/dev/${d.name}`, d]));
	const monitored = listActiveDisks(db, null) as {
		id: number;
		device: string;
		pool: string | null;
		serial: string | null;
	}[];
	const drives = monitored.flatMap((d): DriveSettings[] => {
		const s = saved.get(d.device);
		if (!s || (d.serial && s.serial && d.serial.trim() !== s.serial.trim())) return [];
		return [{ ...s, disk_id: d.id, pool: d.pool }];
	});
	return { drives, locked: locked(db) };
}

export function readFailure(e: unknown): string {
	if (e instanceof ProbeHttpError && e.status === 404) return 'Update the probe to see drive settings.';
	return 'Could not read drive settings from TrueNAS.';
}

export function parseChanges(body: unknown): DriveSettingsChange[] | null {
	const changes = (body as { changes?: unknown } | null)?.changes;
	if (!Array.isArray(changes) || changes.length === 0) return null;
	const values = (v: unknown) =>
		typeof v === 'object' &&
		v !== null &&
		Object.entries(v).every(([k, x]) => (DRIVE_SETTINGS_FIELDS as string[]).includes(k) && typeof x === 'string');
	const ok = changes.every(c => typeof c?.identifier === 'string' && values(c.expected) && values(c.set));
	return ok
		? changes.map(({ identifier, expected, set }: DriveSettingsChange) => ({ identifier, expected, set }))
		: null;
}

export async function saveDriveSettings(
	db: Database,
	probe: DriveSettingsProbe,
	changes: DriveSettingsChange[],
): Promise<DriveSettingsResult> {
	const why = locked(db);
	if (why) return failed('unavailable', why.reason);
	let list: DriveSettingsList;
	try {
		list = await readDriveSettings(db, probe);
	} catch (e) {
		return failed('unreachable', readFailure(e));
	}
	const rows = new Map(list.drives.map(d => [d.identifier, d]));
	if (changes.some(c => !rows.has(c.identifier))) {
		return failed('invalid', 'One of these drives is no longer monitored. Reload the page.');
	}
	const access = await openWriteAccess(db, probe);
	if ('refused' in access) return failed('unavailable', access.refused);
	let res: DriveSettingsResult;
	try {
		res = await probe.updateDiskSettings(access.credential, changes);
	} catch (e) {
		res = failed('unconfirmed', `The probe did not answer, so some changes may have been saved: ${errString(e)}`);
	}
	const codes = new Map(res.disks.map(d => [d.identifier, d.code]));
	const fields = {
		actor: getAdminAccount(db)?.username ?? null,
		code: res.code,
		drives: changes.map(c => ({
			disk_id: rows.get(c.identifier)!.disk_id,
			fields: Object.keys(c.set),
			code: codes.get(c.identifier) ?? null,
		})),
	};
	if (res.ok) log.info('drive settings saved', fields);
	else log.warn('drive settings not all saved', { ...fields, message: res.message });
	return res;
}
