import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { programs } from './poller/attribution/knowledge/registry';
import { maskArgv, maskCommand, maskCommandLine } from './secretMask';

const cases = JSON.parse(
	readFileSync(join(import.meta.dir, '../../../probe/internal/secretmask/cases.json'), 'utf8'),
) as { argv: { in: string[]; out: string[] }[]; command: { in: string; out: string }[] };

test('masks every argv case the probe does', () => {
	for (const c of cases.argv) expect({ in: c.in, out: maskArgv(c.in) }).toEqual({ in: c.in, out: c.out });
});

test('masks every command case the probe does', () => {
	for (const c of cases.command) expect({ in: c.in, out: maskCommand(c.in) }).toEqual({ in: c.in, out: c.out });
});

test('masking a stored line again changes nothing', () => {
	for (const c of cases.command) expect(maskCommandLine(c.out)).toBe(c.out);
	for (const c of cases.argv) {
		const once = maskCommandLine(c.in.join(' '));
		expect(maskCommandLine(once)).toBe(once);
		// A stored line cannot recover a boundary inside a whitespace-bearing argument.
		if (c.in.every(arg => !/\s/.test(arg))) expect(once).toBe(maskCommandLine(c.out.join(' ')));
	}
});

test('changes no command line the knowledge base recognises a program by', () => {
	for (const program of programs)
		for (const fixture of [...program.fixtures.match, ...program.fixtures.noMatch]) {
			const line = fixture.commandLine;
			if (line) expect({ id: program.id, line: maskCommandLine(line) }).toEqual({ id: program.id, line });
		}
});
