import type { Database } from 'bun:sqlite';
import { deleteRemedyWriteKey } from './remedyWriteKey';

// The TrueNAS API key core holds on the probe's behalf (#242). See the
// `db/queries/platformCredential.ts` row in src/core/server/CLAUDE.md for why
// this is its own table and why the key is stored recoverably.

// Mechanisms the probe accepts on PUT /platform/credential. `auto` is the only
// value that connects across the whole support window — SCRAM is 27+, PLAIN
// is everything before it (#233).
export const AUTH_MECHANISMS = ['auto', 'scram', 'plain'] as const;
export type AuthMechanism = (typeof AUTH_MECHANISMS)[number];

// The credential with its key. Never leaves the server: the only consumer is
// the poll loop's push to the probe.
export type PlatformCredential = {
	host: string;
	username: string;
	apiKey: string;
	tlsSkipVerify: boolean;
	mechanism: AuthMechanism;
	updatedAt: number;
	// Monotonic per save. What the poll loop's pusher compares against —
	// `updatedAt` cannot, since unixepoch() cannot separate two saves in one
	// second.
	revision: number;
};

// What a read path may return: every field except the key.
export type PlatformCredentialInfo = Omit<PlatformCredential, 'apiKey'> & { configured: true };

export type PlatformCredentialInput = {
	host: string;
	username: string;
	apiKey: string;
	tlsSkipVerify?: boolean;
	mechanism?: string;
};

// Thrown for a body the operator can fix. The message names the JSON field, not
// the column — it is rendered verbatim in the setup form.
export class PlatformCredentialError extends Error {}

const SELECT_COLS = 'host, username, api_key, tls_skip_verify, auth_mechanism, updated_at, revision';

type Row = {
	host: string;
	username: string;
	api_key: string;
	tls_skip_verify: number;
	auth_mechanism: string;
	updated_at: number;
	revision: number;
};

function rowToCredential(row: Row): PlatformCredential {
	return {
		host: row.host,
		username: row.username,
		apiKey: row.api_key,
		tlsSkipVerify: row.tls_skip_verify !== 0,
		// A mechanism this build has no copy for reads as `auto` rather than
		// failing: the stored value came from a validated write, so an unknown one
		// means a downgrade, and refusing to connect is the worse answer.
		mechanism: isMechanism(row.auth_mechanism) ? row.auth_mechanism : 'auto',
		updatedAt: row.updated_at,
		revision: row.revision,
	};
}

function isMechanism(value: string): value is AuthMechanism {
	return (AUTH_MECHANISMS as readonly string[]).includes(value);
}

// Reads the credential including the key. Callers must not put the result on a
// response — use getPlatformCredentialInfo for anything the browser sees.
export function getPlatformCredential(db: Database): PlatformCredential | null {
	const row = db.prepare(`SELECT ${SELECT_COLS} FROM platform_credential WHERE id = 1`).get() as Row | null;
	return row ? rowToCredential(row) : null;
}

// The read model for the API: the credential's shape, never its secret.
export function getPlatformCredentialInfo(db: Database): PlatformCredentialInfo | null {
	const stored = getPlatformCredential(db);
	if (!stored) return null;
	const { apiKey: _apiKey, ...safe } = stored;
	return { ...safe, configured: true };
}

export function savePlatformCredential(db: Database, input: PlatformCredentialInput): PlatformCredentialInfo {
	const host = input.host?.trim() ?? '';
	const username = input.username?.trim() ?? '';
	// Not trimmed — an API key is opaque, and silently altering a secret to make
	// it "look right" turns a paste error into an authentication mystery.
	const apiKey = input.apiKey ?? '';

	if (!host) throw new PlatformCredentialError('host is required');
	if (!username) throw new PlatformCredentialError('username is required');
	if (!apiKey) throw new PlatformCredentialError('api_key is required');

	const rawMechanism = (input.mechanism ?? 'auto').trim().toLowerCase();
	const mechanism = rawMechanism === '' ? 'auto' : rawMechanism;
	if (!isMechanism(mechanism)) {
		throw new PlatformCredentialError(`auth_mechanism must be one of ${AUTH_MECHANISMS.join(', ')}`);
	}

	// Defaults on, because TrueNAS ships a self-signed certificate.
	const tlsSkipVerify = input.tlsSkipVerify ?? true;

	// The write key goes wherever this address points, and a host can claim any
	// identity (#489): a new address means the operator enters that key again.
	if (getPlatformCredential(db)?.host !== host) deleteRemedyWriteKey(db);

	db.prepare(
		`INSERT INTO platform_credential (id, host, username, api_key, tls_skip_verify, auth_mechanism, updated_at, revision)
		 VALUES (1, ?, ?, ?, ?, ?, unixepoch(), 1)
		 ON CONFLICT(id) DO UPDATE SET
		   host            = excluded.host,
		   username        = excluded.username,
		   api_key         = excluded.api_key,
		   tls_skip_verify = excluded.tls_skip_verify,
		   auth_mechanism  = excluded.auth_mechanism,
		   updated_at      = excluded.updated_at,
		   revision        = platform_credential.revision + 1`,
	).run(host, username, apiKey, tlsSkipVerify ? 1 : 0, mechanism);

	const info = getPlatformCredentialInfo(db);
	db.query("DELETE FROM config WHERE key IN ('remedy_host_id', 'remedy_host_revision')").run();
	if (!info) throw new Error('platform credential vanished immediately after write');
	return info;
}

// Forgets core's copy only. Clearing the probe's is the route's job — see
// clearOnProbe in routes/api/platform.ts.
export function deletePlatformCredential(db: Database): boolean {
	deleteRemedyWriteKey(db);
	db.query("DELETE FROM config WHERE key IN ('remedy_host_id', 'remedy_host_revision')").run();
	return db.prepare('DELETE FROM platform_credential WHERE id = 1').run().changes > 0;
}
