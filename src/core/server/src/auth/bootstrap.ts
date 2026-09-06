import type { Database } from 'bun:sqlite';
import {
	AdminAccountError,
	adminAccountExists,
	createAdminAccount,
	deleteAdminAccount,
	insertAdminAccount,
} from '../db/queries/adminAccount';
import { deletePlatformCredential } from '../db/queries/platformCredential';

export type BootstrapLogger = { log: (msg: string) => void; warn: (msg: string) => void };

export type BootstrapResult = { reset: boolean; seeded: boolean };

const consoleLogger: BootstrapLogger = { log: m => console.log(m), warn: m => console.warn(m) };

// Runs once per boot, before the app is built: applies AUTH_RESET, then seeds
// the admin account from the environment if there is none (#243).
export async function bootstrapAdminAccount(
	db: Database,
	env: NodeJS.ProcessEnv = process.env,
	log: BootstrapLogger = consoleLogger,
): Promise<BootstrapResult> {
	const reset = applyAuthReset(db, env, log);
	const seeded = await seedFromEnv(db, env, log);
	return { reset, seeded };
}

// The escape hatch for a forgotten password. Both credentials go together:
// whoever can set an env var on the container can already read the database off
// the volume, so keeping the platform key would protect nothing.
function applyAuthReset(db: Database, env: NodeJS.ProcessEnv, log: BootstrapLogger): boolean {
	const raw = (env.AUTH_RESET ?? '').trim().toLowerCase();
	if (raw !== '1' && raw !== 'true') return false;

	const hadAccount = deleteAdminAccount(db);
	const hadKey = deletePlatformCredential(db);
	log.warn(
		`⚠  AUTH_RESET is set — deleted ${hadAccount ? 'the admin account' : 'no admin account'} and ` +
			`${hadKey ? 'the TrueNAS API key' : 'no TrueNAS API key'}. This instance is back at first-run setup. ` +
			'Unset AUTH_RESET, or it fires again on every restart.',
	);
	return true;
}

// AUTH_USERNAME / AUTH_PASSWORD / AUTH_PASSWORD_HASH are first-boot seeds, not
// configuration: they are read only when no account exists, so changing them
// later does nothing. Keeps IaC deploys working without a browser.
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
		// A rejected seed must not take the server down: setup is still reachable,
		// and a half-typed compose file is a bad reason to have no dashboard.
		const why = e instanceof AdminAccountError ? e.message : String(e);
		log.warn(`⚠  could not seed the admin account from the environment: ${why}`);
		return false;
	}
	log.log(`seeded the admin account "${username}" from the environment; first-run setup starts at the TrueNAS key`);
	return true;
}
