// Danger-zone endpoints: export, import and reset the whole database.
//
// Everything else under /api reads or tweaks a setting. These three hand out a
// complete copy of the database, replace it, or destroy it — so they carry
// their own controls on top of the /api/* auth guard:
//
//  1. AUTH MUST BE CONFIGURED. SpinWatch runs open when no credentials are set
//     (see docs/AUTH.md) — a deliberate choice that keeps local dev and the
//     screenshot loop friction-free. That trade is fine for reading drive
//     stats; it is not fine for an unauthenticated `curl` that walks off with
//     the database or wipes it. These routes 403 unless auth is enabled,
//     regardless of what else is configured.
//
//  2. POST ONLY, INCLUDING EXPORT. The session cookie is SameSite=Lax, which
//     still rides top-level GET navigations — so a GET export could be
//     triggered by a link on a hostile page. Nothing here is reachable by
//     navigation.
//
//  3. A CONFIRMATION HEADER. Each request must carry X-SpinWatch-Confirm set to
//     the operation name. A custom header cannot be attached to a cross-origin
//     request without a CORS preflight this server never answers, so this
//     closes the CSRF path that ambient cookie auth would otherwise leave open
//     on a state-changing POST. It is also a second, explicit signal of intent
//     from any script driving the API.
//
//  4. ONE AT A TIME. A mutex serialises the three operations. Concurrent
//     imports would interleave two payloads into one database.
//
//  5. A SAFETY COPY FIRST. Import and reset snapshot the current database
//     before touching it (db/maintenance.ts), so the operation is recoverable
//     by hand from the data volume.
//
// Session-signing state is preserved across import and reset — see the header
// comment in db/maintenance.ts for why that is a security property, not a
// convenience.

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Database } from 'bun:sqlite';
import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthConfig } from '../../auth';
import { PRINCIPAL_KEY } from '../../auth';
import {
	backupDatabase,
	importDatabase,
	inspectBackupFile,
	looksLikeSqlite,
	resetDatabase,
	snapshotTo,
} from '../../db/maintenance';

const CONFIRM_HEADER = 'x-spinwatch-confirm';

// Upload ceiling for a restore. Generous for a homelab history (the DB is
// mostly narrow time-series rows) while still bounding what an authenticated
// but careless caller can push into memory and onto the data volume.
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

function principalOf(c: Context): string {
	return (c.get(PRINCIPAL_KEY) as string | undefined) ?? 'unknown';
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

// Guard shared by all three routes: auth configured, and intent confirmed.
function guard(c: Context, auth: AuthConfig | undefined, operation: string): Response | null {
	if (!auth?.enabled) {
		return c.json(
			{
				error:
					'database maintenance is disabled because this server has no credentials configured. ' +
					'Set AUTH_USERNAME and AUTH_PASSWORD (see docs/AUTH.md) and restart before using the danger zone.',
			},
			403,
		);
	}
	if (c.req.header(CONFIRM_HEADER) !== operation) {
		return c.json({ error: `missing or incorrect ${CONFIRM_HEADER} header (expected "${operation}")` }, 428);
	}
	return null;
}

const BUSY = { error: 'another database maintenance operation is already running' };

// `onDatabaseReplaced` lets the poll loop drop state it cached from the old
// database — currently its `daemon_sessions` id. Optional so tests and
// probe-less deployments can mount the routes without a loop to notify.
export function maintenanceRoutes(db: Database, auth?: AuthConfig, onDatabaseReplaced?: () => void) {
	const app = new Hono();

	// Never let a bookkeeping failure fail the operation itself: by the time this
	// runs the import or reset has already committed.
	function notifyReplaced(): void {
		try {
			onDatabaseReplaced?.();
		} catch (err) {
			console.error('post-maintenance poller notification failed:', err);
		}
	}

	// Hands back a consistent snapshot of the whole database. The response body
	// contains everything the DB holds — including API-key hashes and the
	// session-signing secret — so it is marked no-store and never cached.
	app.post('/maintenance/export', async c => {
		const blocked = guard(c, auth, 'export');
		if (blocked) return blocked;

		const path = tempPath('export');
		let result: { bytes: number; body: ArrayBuffer } | null;
		try {
			result = await exclusive(async () => {
				const bytes = snapshotTo(db, path);
				return { bytes, body: await Bun.file(path).arrayBuffer() };
			});
		} finally {
			// In a finally, not after the await: a throw from VACUUM INTO (disk
			// full, permissions) would otherwise leave a partial copy of the whole
			// database — key hashes and the signing secret included — in tmpdir.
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

	// Replaces the database's contents with an uploaded snapshot. Validated
	// before anything is touched, and preceded by an automatic safety copy.
	app.post('/maintenance/import', async c => {
		const blocked = guard(c, auth, 'import');
		if (blocked) return blocked;

		// Checked BEFORE formData() parses, which buffers the whole body — a
		// post-parse check bounds what we keep, not what we allocate.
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
		// Reject on the magic bytes before this ever reaches SQLite.
		if (!looksLikeSqlite(bytes)) return c.json({ error: 'that file is not a SQLite database' }, 400);

		const path = tempPath('import');
		try {
			await Bun.write(path, bytes);

			const result = await exclusive(async () => {
				// Validate BEFORE taking the safety copy. The backup ring holds five
				// entries; backing up first meant five rejected uploads in a row
				// would rotate out every real recovery point without a single byte
				// of the database ever changing.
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
			// Validation failures are the caller's problem (wrong file, newer
			// schema, corrupt upload), not a server fault — report them as 400 with
			// the reason, so the modal can show something actionable.
			const message = (err as Error).message || 'import failed';
			console.error(`database import failed for "${principalOf(c)}":`, err);
			return c.json({ error: message }, 400);
		} finally {
			discard(path);
		}
	});

	// Returns the database to a fresh-install state.
	app.post('/maintenance/reset', async c => {
		const blocked = guard(c, auth, 'reset');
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
