// Database maintenance endpoints: export, import and reset the whole database.
//
// These deliberately do NOT require auth to be configured. SpinWatch runs open
// when the operator sets no credentials (docs/AUTH.md), and gating one corner
// of /api while the rest answers freely protects nothing.
//
// The controls below defend against accidents and hostile pages, not against
// the operator: POST only (a SameSite=Lax cookie still rides a top-level GET),
// a confirmation header no cross-origin request can set without a preflight
// this server never answers, a mutex, and a safety copy taken first.
//
// Import and reset preserve session-signing state — see db/maintenance.ts.

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Database } from 'bun:sqlite';
import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AuthVars, createLoginRateLimiter } from '../../auth';
import { getAdminAccount } from '../../db/queries/adminAccount';
import { log } from '../../log';
import { bumpDataEpoch } from '../../timeline/epoch';
import {
	backupDatabase,
	importDatabase,
	inspectBackupFile,
	InvalidBackupError,
	looksLikeSqlite,
	resetDatabase,
	exportTo,
	snapshotTo,
} from '../../db/maintenance';

const CONFIRM_HEADER = 'x-spinwatch-confirm';

// Bounds what a careless caller can pull into memory and onto the data volume.
const MAX_IMPORT_BYTES = 256 * 1024 * 1024;

// The multipart envelope wraps the file in boundary and header bytes.
const MAX_UPLOAD_BYTES = MAX_IMPORT_BYTES + 64 * 1024;

// Buffers a request body, refusing to allocate past `limit`. c.req.formData()
// takes no size option and will hold a body of any length in memory, and
// content-length is a claim the caller can simply omit — so the ceiling has to
// be enforced while reading rather than checked before or after.
export async function readCapped(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | null> {
	if (!body) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let total = 0;
	const reader = body.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.length;
			if (total > limit) return null;
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.length;
	}
	return out;
}

// Serialises the three operations against each other.
let inFlight: Promise<unknown> | null = null;

async function exclusive<T>(fn: () => Promise<T>): Promise<T | null> {
	if (inFlight) return null;
	const run = (async () => fn())();
	inFlight = run;
	try {
		return await run;
	} finally {
		inFlight = null;
	}
}

// authMiddleware sets a principal only when credentials are configured, and
// rejects unauthenticated requests when they are — so this fallback means one
// specific thing, and says so rather than claiming the caller is unidentified.
const NO_AUTH_CONFIGURED = 'anonymous (server running without auth)';

function principalOf(c: Context<{ Variables: AuthVars }>): string {
	return c.get('principal') ?? NO_AUTH_CONFIGURED;
}

function audit(operation: string, c: Context, detail: Record<string, unknown> = {}): void {
	log.warn('database maintenance', { operation, principal: principalOf(c), ...detail });
}

function tempPath(suffix: string): string {
	return join(tmpdir(), `spinwatch-${suffix}-${crypto.randomUUID()}.db`);
}

function discard(path: string): void {
	try {
		unlinkSync(path);
	} catch {
		// Best effort — a leftover temp file is not worth failing the request.
	}
}

function requireConfirmation(c: Context, operation: string): Response | null {
	if (c.req.header(CONFIRM_HEADER) !== operation) {
		return c.json({ error: `missing or incorrect ${CONFIRM_HEADER} header (expected "${operation}")` }, 428);
	}
	return null;
}

const BUSY = { error: 'another database maintenance operation is already running' };

// `onDatabaseReplaced` lets the poll loop drop state it cached from the old
// database. Optional so tests and probe-less deployments can mount these routes.
export function maintenanceRoutes(db: Database, onDatabaseReplaced?: () => void) {
	// An export is the whole history of the NAS, so a session or token alone is not
	// enough: the admin's password is asked again, with login's lockout.
	const passwordLimiter = createLoginRateLimiter();
	async function checkPassword(c: Context<{ Variables: AuthVars }>): Promise<Response | null> {
		// Every session and token verifies the same single admin account.
		const gate = passwordLimiter.reserve('admin:1');
		if (!gate.allowed) {
			c.header('Retry-After', String(gate.retryAfterSeconds));
			return c.json({ error: 'too many wrong passwords; try again later' }, 429);
		}
		let authenticated = false;
		try {
			const body = (await c.req.json().catch(() => null)) as { password?: unknown } | null;
			const account = getAdminAccount(db);
			const password = typeof body?.password === 'string' ? body.password : '';
			authenticated = Boolean(account && password && (await Bun.password.verify(password, account.passwordHash)));
			return authenticated ? null : c.json({ error: 'wrong password' }, 403);
		} finally {
			if (gate.finish(authenticated))
				log.warn('database export locked out after wrong passwords', { principal: principalOf(c) });
		}
	}

	const app = new Hono<{ Variables: AuthVars }>();

	// By the time this runs the import or reset has already committed, so a failure
	// here must not fail the request.
	function notifyReplaced(): void {
		bumpDataEpoch();
		try {
			onDatabaseReplaced?.();
		} catch (err) {
			log.error('post-maintenance poller notification failed', { err });
		}
	}

	// Never cached. Credentials, the signing secret and the admin's hash are left out
	// (EXPORT_OMITTED); API-key hashes stay, since an import restores them.
	app.post('/maintenance/export', async c => {
		const blocked = requireConfirmation(c, 'export');
		if (blocked) return blocked;
		const denied = await checkPassword(c);
		if (denied) return denied;

		const path = tempPath('export');
		let result: { bytes: number; body: ArrayBuffer } | null;
		try {
			result = await exclusive(async () => {
				const bytes = exportTo(db, path);
				return { bytes, body: await Bun.file(path).arrayBuffer() };
			});
		} finally {
			// A throw from VACUUM INTO would otherwise strand a partial copy of the whole
			// database, key hashes and signing secret included, in tmpdir.
			discard(path);
		}
		if (!result) return c.json(BUSY, 409);

		audit('export', c, { bytes: result.bytes });

		const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
		return new Response(result.body, {
			headers: {
				'content-type': 'application/vnd.sqlite3',
				'content-disposition': `attachment; filename="spinwatch-backup-${stamp}.db"`,
				'content-length': String(result.bytes),
				'cache-control': 'no-store',
			},
		});
	});

	app.post('/maintenance/import', async c => {
		const blocked = requireConfirmation(c, 'import');
		if (blocked) return blocked;

		const raw = await readCapped(c.req.raw.body, MAX_UPLOAD_BYTES);
		if (!raw) {
			return c.json({ error: `file is larger than the ${MAX_IMPORT_BYTES / 1024 / 1024} MB import limit` }, 413);
		}

		// Inferred rather than the DOM `FormData`: under Bun's types these are two
		// different declarations of the same runtime object.
		let form: Awaited<ReturnType<Response['formData']>>;
		try {
			form = await new Response(raw, {
				headers: { 'content-type': c.req.header('content-type') ?? '' },
			}).formData();
		} catch {
			return c.json({ error: 'expected a multipart upload' }, 400);
		}

		const file = form.get('file');
		if (!(file instanceof File)) return c.json({ error: 'no file uploaded' }, 400);
		if (file.size === 0) return c.json({ error: 'uploaded file is empty' }, 400);
		if (file.size > MAX_IMPORT_BYTES) {
			return c.json({ error: `file is larger than the ${MAX_IMPORT_BYTES / 1024 / 1024} MB import limit` }, 413);
		}

		const bytes = new Uint8Array(await file.arrayBuffer());
		if (!looksLikeSqlite(bytes)) return c.json({ error: 'that file is not a SQLite database' }, 400);

		const path = tempPath('import');
		try {
			await Bun.write(path, bytes);

			const result = await exclusive(async () => {
				// Validate before the safety copy: five rejected uploads in a row would
				// otherwise rotate every real recovery point out of the ring.
				const inspection = inspectBackupFile(path);
				if (!inspection.ok) throw new InvalidBackupError(inspection.reason);

				const backup = backupDatabase(db, 'pre-import');
				const imported = importDatabase(db, path);
				return { backup, imported };
			});
			if (!result) return c.json(BUSY, 409);

			// Before the notify: it applies the backup's stored core level, which may
			// filter this line out.
			audit('import', c, {
				sourceBytes: file.size,
				schema: result.imported.migrationId,
				tables: result.imported.tablesCopied,
				rows: result.imported.rowsCopied,
				backup: result.backup?.path ?? 'none (in-memory db)',
			});
			notifyReplaced();

			return c.json({
				ok: true,
				tables: result.imported.tablesCopied,
				rows: result.imported.rowsCopied,
				schema: result.imported.migrationId,
				backedUpTo: result.backup?.path ?? null,
			});
		} catch (err) {
			log.error('database import failed', { principal: principalOf(c), err });
			// Only the payload's own faults are the caller's to see. Anything else —
			// a failed safety copy, a full disk — is ours, and its message can name
			// internal paths, so it stays in the log.
			if (err instanceof InvalidBackupError) return c.json({ error: err.message }, 400);
			return c.json({ error: 'import failed — see the server log' }, 500);
		} finally {
			discard(path);
		}
	});

	app.post('/maintenance/reset', async c => {
		const blocked = requireConfirmation(c, 'reset');
		if (blocked) return blocked;

		const result = await exclusive(async () => {
			const backup = backupDatabase(db, 'pre-reset');
			const reset = resetDatabase(db);
			return { backup, reset };
		});
		if (!result) return c.json(BUSY, 409);
		// After the notify, unlike import: a reset clears any stored level, so the
		// logger is back on LOG_LEVEL by the time this is written.
		notifyReplaced();

		audit('reset', c, {
			tablesCleared: result.reset.tablesCleared,
			backup: result.backup?.path ?? 'none (in-memory db)',
		});

		return c.json({
			ok: true,
			tablesCleared: result.reset.tablesCleared,
			backedUpTo: result.backup?.path ?? null,
		});
	});

	return app;
}
