// Danger-zone endpoints: export, import and reset the whole database.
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
import type { AuthVars } from '../../auth';
import {
	backupDatabase,
	importDatabase,
	inspectBackupFile,
	looksLikeSqlite,
	resetDatabase,
	snapshotTo,
} from '../../db/maintenance';

const CONFIRM_HEADER = 'x-spinwatch-confirm';

// Bounds what a careless caller can pull into memory and onto the data volume.
const MAX_IMPORT_BYTES = 256 * 1024 * 1024;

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
	console.warn(`⚠  DANGER ZONE: ${operation} by "${principalOf(c)}"`, detail);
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
	const app = new Hono<{ Variables: AuthVars }>();

	// By the time this runs the import or reset has already committed, so a failure
	// here must not fail the request.
	function notifyReplaced(): void {
		try {
			onDatabaseReplaced?.();
		} catch (err) {
			console.error('post-maintenance poller notification failed:', err);
		}
	}

	// The response body contains everything the DB holds — API-key hashes and the
	// session-signing secret included — so it is never cached.
	app.post('/maintenance/export', async c => {
		const blocked = requireConfirmation(c, 'export');
		if (blocked) return blocked;

		const path = tempPath('export');
		let result: { bytes: number; body: ArrayBuffer } | null;
		try {
			result = await exclusive(async () => {
				const bytes = snapshotTo(db, path);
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

		// Before formData(), which buffers the whole body into memory.
		const declared = Number(c.req.header('content-length') ?? '0');
		if (Number.isFinite(declared) && declared > MAX_IMPORT_BYTES) {
			return c.json({ error: `file is larger than the ${MAX_IMPORT_BYTES / 1024 / 1024} MB import limit` }, 413);
		}

		let form: FormData;
		try {
			form = await c.req.formData();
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
				if (!inspection.ok) throw new Error(inspection.reason);

				const backup = backupDatabase(db, 'pre-import');
				const imported = importDatabase(db, path);
				return { backup, imported };
			});
			if (!result) return c.json(BUSY, 409);
			notifyReplaced();

			audit('import', c, {
				sourceBytes: file.size,
				schema: result.imported.migrationId,
				tables: result.imported.tablesCopied,
				rows: result.imported.rowsCopied,
				backup: result.backup?.path ?? 'none (in-memory db)',
			});

			return c.json({
				ok: true,
				tables: result.imported.tablesCopied,
				rows: result.imported.rowsCopied,
				schema: result.imported.migrationId,
				backedUpTo: result.backup?.path ?? null,
			});
		} catch (err) {
			const message = (err as Error).message || 'import failed';
			console.error(`database import failed for "${principalOf(c)}":`, err);
			return c.json({ error: message }, 400);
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
