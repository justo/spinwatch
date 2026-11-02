import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
	cursorBefore,
	decodeCursor,
	logDownloadStream,
	readLogEntries,
	type LogCursor,
	type LogQuery,
	type LogSource,
} from './logs';

function line(time: string, level: string, msg: string, attrs: Record<string, unknown> = {}): string {
	return JSON.stringify({ time, level, msg, ...attrs });
}

function write(file: string, lines: string[]) {
	writeFileSync(join(dir, file), lines.join('\n') + '\n');
}

const BOTH: LogSource[] = ['core', 'probe'];

function query(over: Partial<LogQuery> = {}): LogQuery {
	return { limit: 500, cursor: null, sources: BOTH, level: null, ...over };
}

const at = (s: number) => `2026-06-25T04:00:${String(s).padStart(2, '0')}.000Z`;

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'spinwatch-logs-'));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe('merging core and probe', () => {
	beforeEach(() => {
		write('probe.log', [line(at(1), 'INFO', 'p1'), line(at(3), 'WARN', 'p3'), line(at(5), 'INFO', 'p5')]);
		write('core.log', [line(at(2), 'INFO', 'c2'), line(at(4), 'ERROR', 'c4')]);
	});

	test('interleaves both files newest-first, each entry tagged with its source', async () => {
		const page = await readLogEntries(dir, query());
		expect(page.entries.map(e => [e.msg, e.source])).toEqual([
			['p5', 'probe'],
			['c4', 'core'],
			['p3', 'probe'],
			['c2', 'core'],
			['p1', 'probe'],
		]);
		expect(page.has_more).toBe(false);
		expect(page.next_cursor).toBeNull();
	});

	test('a source filter reads only that file', async () => {
		const core = await readLogEntries(dir, query({ sources: ['core'] }));
		expect(core.entries.map(e => e.msg)).toEqual(['c4', 'c2']);
		const probe = await readLogEntries(dir, query({ sources: ['probe'] }));
		expect(probe.entries.map(e => e.msg)).toEqual(['p5', 'p3', 'p1']);
	});

	test('level filters across both sources', async () => {
		const page = await readLogEntries(dir, query({ level: 'warn' }));
		expect(page.entries.map(e => e.msg)).toEqual(['p3']);
		const errors = await readLogEntries(dir, query({ level: 'ERROR' }));
		expect(errors.entries.map(e => e.msg)).toEqual(['c4']);
	});

	test('the legacy exclusive `before` still pages', async () => {
		const page = await readLogEntries(dir, query({ cursor: cursorBefore(new Date(at(4)).getTime()) }));
		expect(page.entries.map(e => e.msg)).toEqual(['p3', 'c2', 'p1']);
	});
});

describe('paging', () => {
	async function pageThrough(over: Partial<LogQuery>): Promise<string[][]> {
		const pages: string[][] = [];
		let cursor: LogCursor | null = null;
		for (let i = 0; i < 20; i++) {
			const page = await readLogEntries(dir, query({ ...over, cursor }));
			pages.push(page.entries.map(e => e.msg));
			if (!page.has_more) break;
			cursor = decodeCursor(page.next_cursor);
			expect(cursor).not.toBeNull();
		}
		return pages;
	}

	test('walks both sources and their rotated backups with nothing lost or repeated', async () => {
		write('probe.log', [line(at(30), 'INFO', 'p30'), line(at(40), 'INFO', 'p40')]);
		write('probe.log.1', [line(at(10), 'INFO', 'p10'), line(at(20), 'INFO', 'p20')]);
		write('core.log', [line(at(35), 'INFO', 'c35')]);
		write('core.log.1', [line(at(5), 'INFO', 'c05'), line(at(25), 'INFO', 'c25')]);

		const pages = await pageThrough({ limit: 2 });
		expect(pages).toEqual([['p40', 'c35'], ['p30', 'c25'], ['p20', 'p10'], ['c05']]);
	});

	test('a burst stamped in one millisecond splits across pages without losing lines', async () => {
		write(
			'core.log',
			Array.from({ length: 5 }, (_, i) => line(at(7), 'INFO', `burst${i}`)),
		);
		write('probe.log', [line(at(6), 'INFO', 'older'), line(at(7), 'INFO', 'probe-same-ms')]);

		const pages = await pageThrough({ limit: 2 });
		const seen = pages.flat();
		expect(seen).toHaveLength(7);
		expect(new Set(seen).size).toBe(7);
		expect(seen.at(-1)).toBe('older');
	});

	test('paging a level filter skips non-matching lines between pages', async () => {
		write('core.log', [line(at(1), 'WARN', 'w1'), line(at(2), 'INFO', 'i2'), line(at(3), 'WARN', 'w3')]);
		write('probe.log', [line(at(4), 'WARN', 'w4'), line(at(5), 'INFO', 'i5')]);
		expect(await pageThrough({ limit: 1, level: 'warn' })).toEqual([['w4'], ['w3'], ['w1']]);
	});
});

describe('readLogEntries level filter', () => {
	// #96: rare non-INFO lines live in an older rotated file, outside the
	// newest-N window. A level filter must still reach them.
	test('finds a WARN buried in a rotated file behind a flood of INFO', async () => {
		write(
			'probe.log',
			Array.from({ length: 600 }, (_, i) => line(at(i % 60), 'INFO', `poll ${i}`)),
		);
		write('probe.log.1', [line('2026-06-25T03:00:00.000Z', 'WARN', 'disk getting warm')]);

		const all = await readLogEntries(dir, query());
		expect(all.entries.some(e => e.level === 'WARN')).toBe(false);

		const warns = await readLogEntries(dir, query({ level: 'warn' }));
		expect(warns.entries).toHaveLength(1);
		expect(warns.entries[0]).toMatchObject({ level: 'WARN', msg: 'disk getting warm', source: 'probe' });
	});
});

describe('readLogEntries search filter', () => {
	beforeEach(() => {
		write('probe.log', [
			line(at(0), 'INFO', 'poll complete', { drives: 4 }),
			line(at(1), 'INFO', 'spun up /dev/sdb', { serial: 'SERIAL123' }),
		]);
		write('probe.log.1', [line('2026-06-25T03:00:00.000Z', 'ERROR', 'smartctl failed', { device: '/dev/sdb' })]);
		write('core.log', [line(at(2), 'WARN', 'probe /pools failed', { err: 'timeout on /dev/sdb' })]);
	});

	test('matches on the message body', async () => {
		const res = await readLogEntries(dir, query({ search: 'spun up' }));
		expect(res.entries.map(e => e.msg)).toEqual(['spun up /dev/sdb']);
	});

	test('matches on an attribute value, across sources and rotated files', async () => {
		const res = await readLogEntries(dir, query({ search: '/dev/sdb' }));
		expect(res.entries.map(e => e.msg)).toEqual(['probe /pools failed', 'spun up /dev/sdb', 'smartctl failed']);
	});

	test('is case-insensitive', async () => {
		const res = await readLogEntries(dir, query({ search: 'SMARTCTL' }));
		expect(res.entries).toHaveLength(1);
		expect(res.entries[0]!.level).toBe('ERROR');
	});

	test('combines level, source and search', async () => {
		const res = await readLogEntries(dir, query({ level: 'error', search: '/dev/sdb' }));
		expect(res.entries.map(e => e.msg)).toEqual(['smartctl failed']);
		const core = await readLogEntries(dir, query({ sources: ['core'], search: '/dev/sdb' }));
		expect(core.entries.map(e => e.msg)).toEqual(['probe /pools failed']);
	});

	test('returns nothing when the term is absent', async () => {
		const res = await readLogEntries(dir, query({ search: 'nonexistent' }));
		expect(res.entries).toHaveLength(0);
	});
});

describe('download', () => {
	test('one source is its files verbatim, oldest backup first', async () => {
		write('probe.log', [line(at(3), 'INFO', 'new')]);
		write('probe.log.1', [line(at(1), 'INFO', 'old')]);
		const text = await new Response(logDownloadStream(dir, ['probe'])).text();
		expect(text).toBe(`${line(at(1), 'INFO', 'old')}\n${line(at(3), 'INFO', 'new')}\n`);
	});

	test('both sources merge oldest-first, each line tagged with its source', async () => {
		write('probe.log', [line(at(1), 'INFO', 'p1'), line(at(3), 'INFO', 'p3')]);
		write('core.log', [line(at(2), 'INFO', 'c2'), 'not json at all']);
		const text = await new Response(logDownloadStream(dir, BOTH)).text();
		const lines = text.trimEnd().split('\n');
		expect(lines).toHaveLength(4);
		expect(JSON.parse(lines[0]!)).toMatchObject({ source: 'probe', msg: 'p1' });
		expect(JSON.parse(lines[1]!)).toMatchObject({ source: 'core', msg: 'c2' });
		// An unparseable line stays beside the line it followed.
		expect(lines[2]).toBe('not json at all');
		expect(JSON.parse(lines[3]!)).toMatchObject({ source: 'probe', msg: 'p3' });
	});
});
