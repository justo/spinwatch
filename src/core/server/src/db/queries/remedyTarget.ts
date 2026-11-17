import type { Database } from 'bun:sqlite';
import { getConfig } from '../index';
import { getPlatformCredential } from './platformCredential';

export const REMEDY_HOST_ID_KEY = 'remedy_host_id';
export const REMEDY_HOST_REVISION_KEY = 'remedy_host_revision';

export function currentRemedyHostId(db: Database): string | null {
	const platform = getPlatformCredential(db);
	const config = getConfig(db);
	return platform && config[REMEDY_HOST_REVISION_KEY] === String(platform.revision)
		? config[REMEDY_HOST_ID_KEY] || null
		: null;
}
