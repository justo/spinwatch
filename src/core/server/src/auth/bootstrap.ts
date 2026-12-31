import type { Database } from 'bun:sqlite';
import {
	AdminAccountError,
	adminAccountExists,
	createAdminAccount,
	deleteAdminAccount,
	insertAdminAccount,
} from '../db/queries/adminAccount';
import { deleteNotificationTarget } from '../db/queries/notifications';
import { deletePlatformCredential } from '../db/queries/platformCredential';
import { deleteRemedyWriteKey } from '../db/queries/remedyWriteKey';
import { log as coreLog } from '../log';

export type BootstrapLogger = { log: (msg: string) => void; warn: (msg: string) => void };

export type BootstrapResult = { reset: boolean; seeded: boolean };

const defaultLogger: BootstrapLogger = { log: m => coreLog.info(m), warn: m => coreLog.warn(m) };

// Runs before the app is built, so initAuth sees the result (#243).
export async function bootstrapAdminAccount(
	db: Database,
	env: NodeJS.ProcessEnv = process.env,
	log: BootstrapLogger = defaultLogger,
): Promise<BootstrapResult> {
	const reset = applyAuthReset(db, env, log);
	const seeded = await seedFromEnv(db, env, log);
	return { reset, seeded };
}

// The new administrator must opt into sending data to any external topic again.
function applyAuthReset(db: Database, env: NodeJS.ProcessEnv, log: BootstrapLogger): boolean {
	const raw = (env.AUTH_RESET ?? '').trim().toLowerCase();
	if (raw !== '1' && raw !== 'true') return false;

	const hadAccount = deleteAdminAccount(db);
	const hadKey = deletePlatformCredential(db);
	const hadWriteKey = deleteRemedyWriteKey(db);
	deleteNotificationTarget(db);
	log.warn(
		`AUTH_RESET is set, so deleted ${hadAccount ? 'the admin account' : 'no admin account'} and ` +
			`${hadKey ? 'the TrueNAS API key' : 'no TrueNAS API key'}${hadWriteKey ? ' and the remedy write key' : ''}. Notifications are off. This instance is back at first-run setup. ` +
			'Unset AUTH_RESET, or it fires again on every restart.',
	);
	return true;
}

// Seeds, not configuration — changing them later does nothing. They exist so an
// IaC deploy that never sees a browser still gets an account.
async function seedFromEnv(db: Database, env: NodeJS.ProcessEnv, log: BootstrapLogger): Promise<boolean> {
	if (adminAccountExists(db)) return false;

	const username = (env.AUTH_USERNAME ?? '').trim();
	const providedHash = (env.AUTH_PASSWORD_HASH ?? '').trim();
	const plaintext = env.AUTH_PASSWORD ?? '';
	if (!username || (!providedHash && !plaintext)) return false;

	try {
		if (providedHash) insertAdminAccount(db, username, providedHash);
		else await createAdminAccount(db, username, plaintext);
	} catch (e) {
		// Never fatal: setup is still reachable, so a mistyped seed is not an outage.
		const why = e instanceof AdminAccountError ? e.message : String(e);
		log.warn(`could not seed the admin account from the environment: ${why}`);
		return false;
	}
	log.log(`seeded the admin account "${username}" from the environment; first-run setup starts at the TrueNAS key`);
	return true;
}
