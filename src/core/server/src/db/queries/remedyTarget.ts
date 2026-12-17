import type { Database } from 'bun:sqlite';
import { getConfig } from '../index';
import { getPlatformCredential } from './platformCredential';

export const REMEDY_HOST_ID_KEY = 'remedy_host_id';
export const REMEDY_HOST_REVISION_KEY = 'remedy_host_revision';
// The credential revision last seen authenticating as Full Admin, so it writes itself.
export const REMEDY_HOST_ADMIN_KEY = 'remedy_host_admin';

export function currentRemedyHostId(db: Database): string | null {
	const platform = getPlatformCredential(db);
	const config = getConfig(db);
	return platform && config[REMEDY_HOST_REVISION_KEY] === String(platform.revision)
		? config[REMEDY_HOST_ID_KEY] || null
		: null;
}

export function platformKeyIsAdmin(db: Database): boolean {
	const platform = getPlatformCredential(db);
	const config = getConfig(db);
	return !!platform && config[REMEDY_HOST_ADMIN_KEY] === String(platform.revision);
}

export function remedyHostAdminValue(revision: number, fullAdmin: boolean): string {
	return fullAdmin ? String(revision) : '';
}
