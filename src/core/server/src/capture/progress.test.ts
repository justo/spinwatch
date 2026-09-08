import { describe, expect, test } from 'bun:test';
import { parseProgressLog, parseProgressRecord } from './progress';

describe('parseProgressRecord', () => {
	test('reads the modern resilver scan line', () => {
		const s = parseProgressRecord(
			100,
			'scan: resilver in progress since Tue Sep  8 14:21:00 2026\n' +
				'1.23T scanned at 245M/s, 890G issued at 177M/s, 3.45T total\n' +
				'889G resilvered, 25.79% done, 04:12:33 to go',
		);
		expect(s).toMatchObject({ kind: 'resilver', percent: 25.79, rate: '177M', eta: '04:12:33' });
	});

	test('prefers the issued rate over the scan rate', () => {
		const s = parseProgressRecord(100, '1.23T scanned at 245M/s, 890G issued at 177M/s, 3.45T total');
		expect(s.rate).toBe('177M');
	});

	test('reads the older single-line format with an h/m eta', () => {
		const s = parseProgressRecord(
			100,
			'scan: resilver in progress since Tue Sep  8 14:21:00 2026\n' +
				'890G scanned out of 3.45T at 177M/s, 4h12m to go\n889G resilvered, 25.79% done',
		);
		expect(s).toMatchObject({ kind: 'resilver', percent: 25.79, rate: '177M', eta: '4h12m' });
	});

	test('recognises a sequential resilver as a rebuild', () => {
		expect(parseProgressRecord(1, 'scan: rebuild in progress since ...').kind).toBe('rebuild');
	});

	test('keeps the text and nulls the fields on an unknown format', () => {
		const s = parseProgressRecord(1, 'scan: something entirely new');
		expect(s).toMatchObject({ percent: null, rate: null, eta: null });
		expect(s.text).toContain('something entirely new');
	});

	test('a finished scrub reports no percent', () => {
		const s = parseProgressRecord(1, 'scan: scrub repaired 0B in 04:12:33 with 0 errors on Sun Sep  6 04:12:33 2026');
		expect(s.percent).toBeNull();
	});
});

describe('parseProgressLog', () => {
	const LOG = [
		'@@ 1000',
		'  scan: resilver in progress since X',
		'        10.00% done, 08:00:00 to go',
		'@@ 2000',
		'  scan: resilver in progress since X',
		'        20.00% done, 07:00:00 to go',
		'@@ 3000',
		'  scan: resilver in progress since X',
		'        61.00% done, 03:00:00 to go',
		'',
	].join('\n');

	test('splits records on the @@ marker, oldest first', () => {
		const samples = parseProgressLog(LOG);
		expect(samples.map(s => [s.at, s.percent])).toEqual([
			[1000, 10],
			[2000, 20],
			[3000, 61],
		]);
	});

	test('keeps only the tail when the log is long', () => {
		const many = Array.from({ length: 500 }, (_, i) => `@@ ${i}\n  scan: resilver in progress\n  ${i / 10}% done`).join(
			'\n',
		);
		const samples = parseProgressLog(many, 5);
		expect(samples).toHaveLength(5);
		expect(samples.at(-1)?.at).toBe(499);
	});

	test('is empty for an empty log rather than throwing', () => {
		expect(parseProgressLog('')).toEqual([]);
	});
});
