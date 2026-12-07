import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

// The remedies are walled off (#425): one directory directs system changes, its
// definitions are pure, and only the files named here may reach into it.
const SRC = join(import.meta.dir, '..');
const REMEDIES = import.meta.dir;

// The one file in remedies/ that reads anything, and it only reads the database.
const READ_SIDE = new Set(['context.ts']);

// Everything outside remedies/ allowed to import it.
const IMPORTERS = new Set([
	'routes/api/remedies.ts',
	'poller/loop/remedy-status.ts',
	'poller/alerts/rules/remedyLapsed.ts',
	'poller/alerts/rules/timerReset.ts',
	'remedyActions/actions.ts',
]);

function files(dir: string): string[] {
	return readdirSync(dir).flatMap(name => {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) return name === 'testdata' ? [] : files(p);
		return p.endsWith('.ts') && !p.endsWith('.test.ts') ? [p] : [];
	});
}

const imports = (src: string) =>
	[...src.matchAll(/(?:from|import|require)\s*\(?\s*['"`]([^'"`]+)['"`]/g)].map(m => m[1]!);

// Each import or re-export statement with whether it brings in types only.
const statements = (src: string) =>
	[...src.matchAll(/^(?:import|export)\s+(type\s+)?[^;]*?from\s*['"]([^'"]+)['"]/gms)].map(m => ({
		typeOnly: m[1] !== undefined,
		spec: m[2]!,
	}));

describe('remedies boundary', () => {
	test('remedy definitions import only shared types, each other, or types from elsewhere', () => {
		const offenders: string[] = [];
		for (const f of files(REMEDIES)) {
			const rel = relative(REMEDIES, f);
			if (READ_SIDE.has(rel)) continue;
			const src = readFileSync(f, 'utf8');
			for (const { typeOnly, spec } of statements(src)) {
				const inside = spec.startsWith('.') && resolve(dirname(f), spec).startsWith(REMEDIES);
				if (spec === '@spinwatch/shared' || inside || typeOnly) continue;
				offenders.push(`${rel} imports ${spec}`);
			}
			for (const i of imports(src)) {
				if (/^(bun:|node:)|^(fs|child_process|net|http|https|os|path)$/.test(i)) offenders.push(`${rel} imports ${i}`);
			}
		}
		expect(offenders).toEqual([]);
	});

	test('remedy definitions are pure: no process, clock, network, filesystem or runtime APIs', () => {
		const offenders: string[] = [];
		for (const f of files(REMEDIES)) {
			const rel = relative(REMEDIES, f);
			if (READ_SIDE.has(rel)) continue;
			const src = readFileSync(f, 'utf8');
			for (const call of ['Bun.', 'require(', 'process.', 'fetch(', 'Date.now(', 'new Date', 'globalThis']) {
				if (src.includes(call)) offenders.push(`${rel} uses ${call}`);
			}
		}
		expect(offenders).toEqual([]);
	});

	test('the read side never writes', () => {
		for (const name of READ_SIDE) {
			const src = readFileSync(join(REMEDIES, name), 'utf8');
			expect(src).not.toMatch(/\b(INSERT|UPDATE|DELETE|REPLACE)\b/);
			expect(src).not.toMatch(/upsertConfig|\.run\(/);
			expect(imports(src).filter(i => /probe-client|^node:/.test(i))).toEqual([]);
		}
	});

	test('only the listed files import the remedies', () => {
		const importers = files(SRC)
			.filter(f => !f.startsWith(REMEDIES))
			.filter(f =>
				imports(readFileSync(f, 'utf8')).some(i => i.startsWith('.') && resolve(dirname(f), i).startsWith(REMEDIES)),
			)
			.map(f => relative(SRC, f));
		expect(importers.sort()).toEqual([...IMPORTERS].sort());
	});
});
