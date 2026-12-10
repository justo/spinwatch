import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isCatalogSpecName, matchSpec } from '@spinwatch/hdddb';
import { openDb } from '../db';
import { apiRoutes } from '../routes/api/index';
import { EventStream } from '../stream';
import { programById, guidanceById } from '../poller/attribution/knowledge/registry';
import { LOG_MESSAGES } from './logs';
import { findUnlabelledValue } from './privacy';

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
			body: JSON.stringify({ sections: ['drives', 'activity', 'processes', 'logs'], identifiers }),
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
	// Activity seconds mean different things per capture, so each session says which.
	expect(text).toContain('"capture":"fanotify"');
	expect(text).toMatch(/"source":"txg_writer"[^}]*"txg_commits":\d+/);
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
	expect(findUnlabelledValue({ disks: [{ catalog_spec: 'not a catalog name' }] })).toBe('$.disks[0].catalog_spec');
	expect(findUnlabelledValue({ 'my-pool': 1 })).toBe('$.<key>');
});

test('a lowercase data string used as a property name is refused', () => {
	expect(findUnlabelledValue({ disks: [{ mypool: true }] })).toBe('$.disks[0].<key>');
	expect(findUnlabelledValue({ seagatebarracuda: 1 })).toBe('$.<key>');
	expect(findUnlabelledValue({ logs: { core: { entries: [{ nginx: 3 }] } } })).toBe('$.logs.core.entries[0].<key>');
});

test('a raw model or name is refused even where it coincides with a catalog name', () => {
	const catalog = matchSpec('WDC WD80EFZZ').name;
	expect(isCatalogSpecName(catalog)).toBe(true);
	expect(findUnlabelledValue({ disks: [{ catalog_spec: catalog }] })).toBeNull();
	expect(findUnlabelledValue({ disks: [{ model: catalog }] })).toBe('$.disks[0].<key>');
	expect(findUnlabelledValue({ disks: [{ catalog_spec: 'WDC WD80EFZZ' }] })).toBe(
		isCatalogSpecName('WDC WD80EFZZ') ? null : '$.disks[0].catalog_spec',
	);
	expect(findUnlabelledValue({ processes: { items: [{ program_id: 'not-a-program' }] } })).toBe(
		'$.processes.items[0].program_id',
	);
});

test('a raw string that equals an enum is refused under a key that does not hold enums', () => {
	expect(findUnlabelledValue({ pools: [{ id: 'pool-1', health: 'ONLINE' }] })).toBeNull();
	expect(findUnlabelledValue({ pools: [{ id: 'ONLINE' }] })).toBe('$.pools[0].id');
	expect(findUnlabelledValue({ processes: { items: [{ id: 'process-1', recognition: 'sleep' }] } })).toBe(
		'$.processes.items[0].recognition',
	);
});

test('omitted identifier columns never reach a labelled report', async () => {
	const columns: [string, string][] = [
		['disks', 'model'],
		['attribution_identities', 'parent_process'],
		['attribution_identities', 'container_id'],
		['attribution_identities', 'runtime'],
		['attribution_identities', 'sample_path'],
		['attribution_identities', 'container_image'],
		['attribution_identities', 'compose_project'],
		['attribution_identities', 'compose_service'],
		['attribution_identities', 'cgroup_path'],
		['wake_attributions', 'process_name'],
		['wake_attributions', 'container_name'],
		['wake_attributions', 'raw_process_name'],
		['io_sessions', 'process_name'],
		['io_sessions', 'container_id'],
	];
	const values = [
		...new Set(
			columns.flatMap(([table, column]) =>
				(db.prepare(`SELECT ${column} AS v FROM ${table}`).all() as { v: unknown }[])
					.map(row => row.v)
					.filter((value): value is string => typeof value === 'string' && value.length >= 4),
			),
		),
	];
	expect(values.length).toBeGreaterThan(10);
	const exported = new Set(stringValues(JSON.parse(await (await report('labelled')).text())));
	const canonical = (value: string) =>
		isCatalogSpecName(value) || programById(value) !== undefined || guidanceById(value) !== undefined;
	for (const value of values)
		if (!canonical(value)) expect({ value, exported: exported.has(value) }).toEqual({ value, exported: false });
});

// Whole string values only: a raw name inside a canonical one (`middlewared` in `truenas-middlewared`) is not a leak.
function stringValues(node: unknown): string[] {
	if (typeof node === 'string') return [node];
	if (Array.isArray(node)) return node.flatMap(stringValues);
	if (node && typeof node === 'object') return Object.values(node).flatMap(stringValues);
	return [];
}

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
