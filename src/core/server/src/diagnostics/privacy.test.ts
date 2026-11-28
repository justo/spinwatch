import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../db';
import { apiRoutes } from '../routes/api/index';
import { EventStream } from '../stream';
import { LOG_MESSAGES } from './logs';
import { findUnlabelledValue } from './privacy';
import { redactSecrets } from './redact';

let dir: string;
let db: Database;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'spinwatch-diagnostic-seed-'));
	const seeded = Bun.spawnSync(['bun', 'run', 'scripts/seed-demo.ts'], {
		cwd: join(import.meta.dir, '../..'),
		env: { ...process.env, DB_PATH: join(dir, 'demo.db') },
	});
	expect(seeded.exitCode).toBe(0);
	db = openDb(join(dir, 'demo.db'));
});

afterAll(() => {
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

function report(identifiers: 'labelled' | 'included') {
	return apiRoutes(db, new EventStream()).fetch(
		new Request('http://localhost/diagnostics/report', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ reason: 'bug', sections: ['drives', 'activity', 'processes', 'logs'], identifiers }),
		}),
	);
}

function storedIdentifiers(): string[] {
	const column = (sql: string) => (db.prepare(sql).all() as { v: string | null }[]).map(row => row.v);
	return [
		...column('SELECT pool AS v FROM pool_memberships'),
		...column('SELECT device AS v FROM pool_memberships'),
		...column('SELECT serial AS v FROM disks'),
		...column('SELECT label AS v FROM disks'),
		...column('SELECT dataset AS v FROM wake_attributions'),
		...column('SELECT dataset AS v FROM io_sessions'),
		...column('SELECT command_line AS v FROM attribution_identities'),
		...column('SELECT container_name AS v FROM attribution_identities'),
		...column('SELECT sample_path AS v FROM attribution_identities'),
		...column('SELECT raw_process AS v FROM attribution_identities WHERE known_cause IS NULL'),
	].filter((value): value is string => typeof value === 'string' && value.length >= 4);
}

test('a labelled report of the demo database holds none of its stored identifiers', async () => {
	const response = await report('labelled');
	expect(response.status).toBe(200);
	const text = await response.text();
	const identifiers = [...new Set(storedIdentifiers())];
	expect(identifiers.length).toBeGreaterThan(10);
	for (const value of identifiers) expect(text).not.toContain(JSON.stringify(value).slice(1, -1));
	expect(findUnlabelledValue(JSON.parse(text))).toBeNull();
});

test('a report with identifiers included carries a legend for its labels', async () => {
	const response = await report('included');
	const body = (await response.json()) as { identifiers: string; legend: Record<string, unknown> };
	expect(body.identifiers).toBe('included');
	const pools = (
		db.prepare("SELECT DISTINCT pool FROM pool_memberships WHERE pool != ''").all() as { pool: string }[]
	).map(r => r.pool);
	expect(Object.values(body.legend)).toEqual(expect.arrayContaining(pools));
	expect(Object.keys(body.legend).some(label => label.startsWith('disk-'))).toBe(true);
});

test('the privacy check names the first value that is not a label, enum or catalog name', () => {
	expect(findUnlabelledValue({ pools: [{ id: 'pool-1', health: 'ONLINE' }] })).toBeNull();
	expect(findUnlabelledValue({ pools: [{ id: 'pool-1', health: 'mypool' }] })).toBe('$.pools[0].health');
	expect(findUnlabelledValue({ disks: [{ model: 'WDC WD80EFZZ', catalog_spec: 'not the match' }] })).toBe(
		'$.disks[0].catalog_spec',
	);
	expect(findUnlabelledValue({ 'my-pool': 1 })).toBe('$.<key>');
});

test('secrets are removed from free text', () => {
	const text = redactSecrets(
		'rclone --password=hunter2 sync https://user:pw@host/x API_KEY="abc def" Bearer abc.def 1-Abcdefghijklmnopqrstuvwxyz0123456789ABCDEF',
	);
	for (const secret of ['hunter2', 'user:pw', 'abc def', 'abc.def', 'Abcdefghijklmnopqrstuvwxyz0123456789ABCDEF'])
		expect(text).not.toContain(secret);
	expect(text).toContain('https://[redacted]@host/x');
});

function sources(root: string): string[] {
	return readdirSync(root).flatMap(name => {
		const path = join(root, name);
		if (statSync(path).isDirectory()) return name === 'diagnostics' || name === 'testdata' ? [] : sources(path);
		return /\.(?:ts|go)$/.test(name) && !/(?:\.test\.ts|_test\.go)$/.test(name) ? [readFileSync(path, 'utf8')] : [];
	});
}

test('every catalogued log message is one the code writes', () => {
	const templated = /^(?:probe \/[a-z/]+ (?:failed|returned unusable data); [a-z]+ attribution skipped|preflight .+)$/;
	const code = {
		core: sources(join(import.meta.dir, '..')).join('\n'),
		probe: sources(join(import.meta.dir, '../../../../probe')).join('\n'),
	};
	for (const [service, messages] of Object.entries(LOG_MESSAGES) as ['core' | 'probe', string[]][]) {
		const missing = messages.filter(message => !templated.test(message) && !code[service].includes(message));
		expect({ service, missing }).toEqual({ service, missing: [] });
	}
});
