import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk } from '..';
import { platterSpans, prunePlatterSpans, recordPlatterWindow } from './platterSpans';

function setup() {
	const db = openMemoryDb();
	return { db, disk: registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL1' }) };
}

const kinds = (db: ReturnType<typeof openMemoryDb>, disk: number) =>
	platterSpans(db, disk, 0, 10_000).map(s => [s.kind, s.startedAt, s.endedAt]);

describe('recordPlatterWindow', () => {
	test('extends a run of the same kind and opens one at a change', () => {
		const { db, disk } = setup();
		recordPlatterWindow(db, disk, 'quiet', 0, 30);
		recordPlatterWindow(db, disk, 'quiet', 30, 60);
		recordPlatterWindow(db, disk, 'busy', 60, 90);
		recordPlatterWindow(db, disk, 'quiet', 90, 120);
		expect(kinds(db, disk)).toEqual([
			['quiet', 0, 60],
			['busy', 60, 90],
			['quiet', 90, 120],
		]);
	});

	test('a window after unsampled time starts a new run rather than bridging it', () => {
		const { db, disk } = setup();
		recordPlatterWindow(db, disk, 'quiet', 0, 30);
		recordPlatterWindow(db, disk, 'quiet', 300, 330);
		expect(kinds(db, disk)).toEqual([
			['quiet', 0, 30],
			['quiet', 300, 330],
		]);
	});

	test('an overlapping window of another kind starts where the last one ended', () => {
		const { db, disk } = setup();
		recordPlatterWindow(db, disk, 'quiet', 0, 30);
		recordPlatterWindow(db, disk, 'busy', 25, 55);
		recordPlatterWindow(db, disk, 'busy', 0, 20);
		expect(kinds(db, disk)).toEqual([
			['quiet', 0, 30],
			['busy', 30, 55],
		]);
	});

	test('prunes runs that ended before retention', () => {
		const { db, disk } = setup();
		recordPlatterWindow(db, disk, 'quiet', 0, 30);
		recordPlatterWindow(db, disk, 'busy', 4 * 86_400, 4 * 86_400 + 30);
		expect(prunePlatterSpans(db, 4 * 86_400 + 30)).toBe(1);
		expect(kinds(db, disk)).toHaveLength(0);
		expect(platterSpans(db, disk, 0, 5 * 86_400)).toHaveLength(1);
	});
});
