import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { LogService } from '@spinwatch/shared';
import {
	cursorBefore,
	decodeCursor,
	logDownloadStream,
	parseLine,
	matchesSearch,
	rawFilterFor,
	readLogEntries,
	readLogSample,
	type LogCursor,
	type LogQuery,
} from './logs';

function line(time: string, level: string, msg: string, attrs: Record<string, unknown> = {}): string {
	return JSON.stringify({ time, level, msg, ...attrs });
}

function write(file: string, lines: string[]) {
	writeFileSync(join(dir, file), lines.join('\n') + '\n');
}

const BOTH: LogService[] = ['core', 'probe'];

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

test('samples recent entries and reserves space for earlier warnings and errors across rotation', async () => {
	const now = Date.parse(at(30));
	const before = (offset: number) => new Date(now - offset * 1000).toISOString();
	write('core.log.1', [
		line(before(1000), 'ERROR', 'outside window'),
		...Array.from({ length: 101 }, (_, i) => line(before(300 - i), 'WARN', `warning ${i}`)),
		line(before(180), 'ERROR', 'earlier error'),
	]);
	write('core.log', [
		...Array.from({ length: 110 }, (_, i) => line(before(120 - i), 'INFO', `context ${i}`)),
		line(before(-10), 'ERROR', 'future entry'),
	]);
	const sample = await readLogSample(dir, 'core', now - 400_000, now);
	expect(sample.truncated).toBe(true);
	expect(sample.entries.map(entry => entry.msg)).toEqual([
		...Array.from({ length: 100 }, (_, i) => `context ${109 - i}`),
		'earlier error',
		...Array.from({ length: 99 }, (_, i) => `warning ${100 - i}`),
	]);
	const recentOnly = await readLogSample(dir, 'core', now - 30_000, now);
	expect(recentOnly.truncated).toBe(false);
	expect(recentOnly.entries).toHaveLength(20);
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

describe('a torn write', () => {
	test('a half-written newest line is skipped and does not stall its source in the merge', async () => {
		write('probe.log', [line(at(1), 'INFO', 'p1'), line(at(3), 'INFO', 'p3')]);
		writeFileSync(
			join(dir, 'probe.log'),
			`${line(at(1), 'INFO', 'p1')}\n${line(at(3), 'INFO', 'p3')}\n{"time":"${at(5)}","lev`,
			{
				flag: 'w',
			},
		);
		write('core.log', [line(at(2), 'INFO', 'c2'), line(at(4), 'INFO', 'c4')]);
		const page = await readLogEntries(dir, query());
		expect(page.entries.map(e => e.msg)).toEqual(['c4', 'p3', 'c2', 'p1']);
	});
});

describe('the raw prefilter', () => {
	const lines = [
		line(at(1), 'WARN', 'probe /pools failed', { err: 'timeout on /dev/sdb' }),
		line(at(2), 'INFO', 'sweep', { datasets: ['tank/a', 'tank/b'], nested: { pool: 'Tank', n: 3 } }),
		'{"time":"2026-06-25T04:00:03.000Z","level":"INFO","msg":"big","bytes":1e+06}',
		line(at(4), 'INFO', 'say "quoted" <here> & there'),
		'{"time":"2026-06-25T04:00:05.000Z","msg":"no level at all"}',
		line(at(6), 'error', 'lower-case level'),
	];
	const needles = [
		'sdb',
		'TANK',
		'tank/a","tank/b',
		'"pool":"tank"',
		'1000000',
		'"quoted"',
		'<here>',
		'level',
		'nothing',
	];

	test('never rejects a line the parsed filter would keep', () => {
		for (const raw of lines) {
			const entry = parseLine(raw, 'core')!;
			for (const level of [null, 'INFO', 'WARN', 'ERROR']) {
				for (const needle of [null, ...needles.map(n => n.toLowerCase())]) {
					const kept = (!level || entry.level === level) && (!needle || matchesSearch(entry, needle));
					if (kept)
						expect({ raw, level, needle, raw_ok: rawFilterFor(level, needle)(raw) }).toMatchObject({ raw_ok: true });
				}
			}
		}
	});
});

describe('a filter over the full rotated history', () => {
	// ~5 MiB per file, four files a source: what a long-running install holds.
	function fill(file: string, hour: number, marker: string) {
		const pad = 'x'.repeat(150);
		const rows: string[] = [];
		for (let i = 0; i < 26_000; i++) {
			const t = `2026-06-25T${String(hour).padStart(2, '0')}:${String(Math.floor(i / 600) % 60).padStart(2, '0')}:${String(Math.floor(i / 10) % 60).padStart(2, '0')}.${String(i % 1000).padStart(3, '0')}Z`;
			rows.push(line(t, i === 13_000 ? 'WARN' : 'INFO', i === 13_000 ? marker : 'poll complete', { pad, i }));
		}
		write(file, rows);
	}

	test('finds the rare lines without holding the event loop for more than a file at a time', async () => {
		let hour = 0;
		for (const source of ['core', 'probe'] as const) {
			for (const suffix of ['.3', '.2', '.1', '']) fill(`${source}.log${suffix}`, hour++, `needle-${source}${suffix}`);
		}

		let last = performance.now();
		let worstStall = 0;
		const ticker = setInterval(() => {
			const now = performance.now();
			worstStall = Math.max(worstStall, now - last);
			last = now;
		}, 1);
		const started = performance.now();
		const warns = await readLogEntries(dir, query({ level: 'warn' }));
		const found = await readLogEntries(dir, query({ search: 'needle-probe.2' }));
		const elapsed = performance.now() - started;
		clearInterval(ticker);

		expect(warns.entries).toHaveLength(8);
		expect(found.entries.map(e => e.msg)).toEqual(['needle-probe.2']);
		expect(worstStall).toBeLessThan(250);
		expect(elapsed).toBeLessThan(5_000);
	}, 60_000);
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
