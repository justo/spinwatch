import { describe, expect, test } from 'bun:test';
import { selectPrimary } from './selectPrimary';
import type { WakeAttribution } from '../../../db';
import { buildSnapshotAttributions } from '../causes/snapshot';
import { buildTxgAttributions } from '../causes/txg';

const WAKE_UNIX = 1_700_000_000;
const WAKE = new Date(WAKE_UNIX * 1000);

function attr(over: Partial<WakeAttribution>): WakeAttribution {
	return {
		process_name: 'x',
		pid: null,
		container_id: null,
		container_name: null,
		pool: 'tank',
		source: 'file',
		read_seconds: 0,
		write_seconds: 0,
		first_event_at: WAKE_UNIX - 10,
		last_event_at: WAKE_UNIX - 10,
		confidence: 'medium',
		is_primary: false,
		...over,
	} as WakeAttribution;
}

const primaryOf = (rows: WakeAttribution[]) => selectPrimary(rows, { wakeAt: WAKE }).find(a => a.is_primary);

describe('selectPrimary', () => {
	// The shape behind "111 appearances, 11 wakes caused": our own poll loop
	// lands early in every window, so earliest-wins handed it the wake and the
	// txg flush that actually reached the platter lost.
	test('a txg flush at the wake beats an earlier file event', () => {
		const winner = primaryOf([
			attr({ process_name: 'bun', source: 'file', first_event_at: WAKE_UNIX - 28, last_event_at: WAKE_UNIX - 28 }),
			attr({
				process_name: 'ZFS txg sync',
				source: 'txg',
				confidence: 'high',
				first_event_at: WAKE_UNIX - 1,
				last_event_at: WAKE_UNIX - 1,
			}),
		]);
		expect(winner?.process_name).toBe('ZFS txg sync');
	});

	test('a post-wake responder never wins', () => {
		const winner = primaryOf([
			attr({ process_name: 'responder', confidence: 'low', last_event_at: WAKE_UNIX + 1 }),
			attr({ process_name: 'waker', last_event_at: WAKE_UNIX - 20 }),
		]);
		expect(winner?.process_name).toBe('waker');
	});

	// Measured from the wake, not the tail: otherwise a cause still running
	// after the spin-up outranks one that stopped just before it.
	test('a window straddling the wake is measured from the wake', () => {
		const winner = primaryOf([
			attr({
				process_name: 'straddler',
				confidence: 'high',
				first_event_at: WAKE_UNIX - 5,
				last_event_at: WAKE_UNIX + 9,
			}),
			attr({ process_name: 'nearer', confidence: 'high', last_event_at: WAKE_UNIX - 1 }),
		]);
		expect(winner?.process_name).toBe('nearer');
	});

	test('score separates two file rows at the same distance, and the loser is no tie', () => {
		const rows = selectPrimary(
			[
				attr({ process_name: 'weaker', last_event_at: WAKE_UNIX - 3, score: 0.2 }),
				attr({ process_name: 'stronger', last_event_at: WAKE_UNIX - 3, score: 0.9 }),
			],
			{ wakeAt: WAKE },
		);
		expect(rows.find(a => a.is_primary)?.process_name).toBe('stronger');
		expect(rows.find(a => a.process_name === 'weaker')?.relation).toBeUndefined();
	});

	test('all-low leaves no primary rather than picking a responder', () => {
		const rows = selectPrimary([attr({ confidence: 'low' }), attr({ confidence: 'low' })], { wakeAt: WAKE });
		expect(rows.some(a => a.is_primary)).toBe(false);
	});
});

const at = (secondsBefore: number) => ({
	first_event_at: WAKE_UNIX - secondsBefore,
	last_event_at: WAKE_UNIX - secondsBefore,
});
const txg = (first: number, last = first, process_name = 'ZFS txg sync') =>
	attr({
		process_name,
		source: 'txg',
		confidence: 'high',
		first_event_at: WAKE_UNIX - first,
		last_event_at: WAKE_UNIX - last,
	});
const write = (name: string, secondsBefore: number, over: Partial<WakeAttribution> = {}) =>
	attr({ process_name: name, write_seconds: 2, dataset: 'tank/media', score: 0.6, ...at(secondsBefore), ...over });
const read = (name: string, secondsBefore: number, over: Partial<WakeAttribution> = {}) =>
	attr({ process_name: name, read_seconds: 2, dataset: 'tank/media', score: 0.6, ...at(secondsBefore), ...over });

const META = 'ZFS metadata sync';
const meta = (first: number, last = first) => txg(first, last, META);

const run = (rows: WakeAttribution[]) => selectPrimary(rows, { wakeAt: WAKE });
const byName = (rows: WakeAttribution[], name: string) => rows.find(a => a.process_name === name)!;

describe('a txg flush is the mechanism of a write seen before it', () => {
	test('the writer takes the flush’s proximity and the flush is marked as its commit', () => {
		const rows = run([read('jellyfin', 5), write('smbd', 20), txg(15, 1)]);
		expect(byName(rows, 'smbd').is_primary).toBe(true);
		expect(byName(rows, 'ZFS txg sync').relation).toBe('flush');
		expect(byName(rows, 'jellyfin').relation).toBeUndefined();
	});

	test('a write that began after the first flush cannot have dirtied it', () => {
		const rows = run([write('smbd', 10), txg(15, 1)]);
		expect(byName(rows, 'ZFS txg sync').is_primary).toBe(true);
		expect(byName(rows, 'ZFS txg sync').relation).toBeUndefined();
	});

	test('a read dirties nothing, so a same-second read and flush tie', () => {
		for (const rows of [run([read('jellyfin', 3), txg(3)]), run([txg(3), read('jellyfin', 3)])]) {
			expect(byName(rows, 'jellyfin').is_primary).toBe(true);
			expect(byName(rows, 'ZFS txg sync').relation).toBe('tie');
		}
	});

	test('a write on another pool, or on no resolved dataset, explains nothing', () => {
		for (const dataset of ['boot-pool/ROOT/data', null]) {
			const rows = run([write('bun', 20, { dataset }), txg(15, 1)]);
			expect(byName(rows, 'ZFS txg sync').is_primary).toBe(true);
		}
	});

	test('a snapshot is the cause of the metadata flush that commits it', () => {
		for (const op of ['ZFS snapshot', 'ZFS snapshot destroy']) {
			const snap = attr({ process_name: op, source: 'zfs', confidence: 'high', dataset: 'tank/a', ...at(9) });
			const rows = run([meta(8, 1), snap]);
			expect(byName(rows, op).is_primary).toBe(true);
			expect(byName(rows, META).relation).toBe('flush');
		}
	});

	test('a snapshot on another pool, or after the flush, explains nothing', () => {
		for (const over of [
			{ dataset: 'pool2/a', ...at(9) },
			{ dataset: 'tank/a', ...at(7) },
		]) {
			const snap = attr({ process_name: 'ZFS snapshot', source: 'zfs', confidence: 'high', ...over });
			const rows = run([meta(8, 1), snap]);
			expect(byName(rows, META).is_primary).toBe(true);
			expect(byName(rows, META).relation).toBeUndefined();
		}
	});

	// On a parked pool the txg commits only after the spin-up, seconds after the event.
	test('a snapshot well before its flush still explains it', () => {
		const snap = attr({
			process_name: 'ZFS snapshot',
			source: 'zfs',
			confidence: 'high',
			dataset: 'tank/a',
			...at(14),
		});
		const rows = run([meta(1), snap]);
		expect(byName(rows, 'ZFS snapshot').is_primary).toBe(true);
		expect(byName(rows, META).relation).toBe('flush');
	});

	test('a snapshot whose two txgs land two samples apart still explains the flush', () => {
		const snap = attr({
			process_name: 'ZFS snapshot',
			source: 'zfs',
			confidence: 'high',
			dataset: 'tank/a',
			...at(12),
		});
		const rows = run([meta(11, 1), snap]);
		expect(byName(rows, 'ZFS snapshot').is_primary).toBe(true);
		expect(byName(rows, META).relation).toBe('flush');
	});

	test('a snapshot still explains its flush when second rounding widens the observed gap', () => {
		const snapshotTime = WAKE.getTime() - 6025;
		const snapshotAt = new Date(snapshotTime).toISOString();
		const flushAt = new Date(snapshotTime + 5050).toISOString();
		const snapshots = buildSnapshotAttributions(
			[
				{
					pool: 'tank',
					op: 'create',
					dataset: 'tank/a',
					names: ['auto-1'],
					count: 1,
					start: snapshotAt,
					end: snapshotAt,
				},
			],
			WAKE,
			'tank',
		);
		const flushes = buildTxgAttributions(
			[{ pool: 'tank', txg: 175, ndirty: 0, nwritten: 696320, at: flushAt }],
			WAKE,
			'tank',
		);
		const rows = run([...flushes, ...snapshots]);
		const snapshot = byName(rows, 'ZFS snapshot');
		const flush = byName(rows, META);
		expect(flush.first_event_at - snapshot.first_event_at).toBe(6);
		expect(snapshot.is_primary).toBe(true);
		expect(flush.relation).toBe('flush');
	});

	test('a snapshot carries no file data, so it does not explain a data flush', () => {
		const snap = attr({ process_name: 'ZFS snapshot', source: 'zfs', confidence: 'high', dataset: 'tank/a', ...at(9) });
		const rows = run([txg(8, 1), snap]);
		expect(byName(rows, 'ZFS txg sync').relation).toBeUndefined();
	});

	test('a file write dirties data, so it does not explain a metadata flush', () => {
		const rows = run([write('smbd', 20), meta(15, 1)]);
		expect(byName(rows, META).is_primary).toBe(true);
		expect(byName(rows, META).relation).toBeUndefined();
	});

	test('a running scrub writes scan state in every txg: it explains that metadata flush only', () => {
		const scrub = attr({
			process_name: 'ZFS scrub',
			source: 'zfs',
			confidence: 'high',
			...at(9),
			last_event_at: WAKE_UNIX + 30,
		});
		const rows = run([meta(8, -30), scrub]);
		expect(byName(rows, 'ZFS scrub').is_primary).toBe(true);
		expect(byName(rows, META).relation).toBe('flush');
		expect(byName(run([txg(8, 1), scrub]), 'ZFS txg sync').relation).toBeUndefined();
	});

	test('two writers before one flush are equally its cause', () => {
		const rows = run([write('smbd', 20), write('rsync', 12), txg(10, 1)]);
		expect(byName(rows, 'smbd').is_primary).toBe(true);
		expect(byName(rows, 'rsync').relation).toBe('tie');
		expect(byName(rows, 'ZFS txg sync').relation).toBe('flush');
	});

	test('a writer still running after the wake is a responder, so the flush stands', () => {
		const rows = run([write('rsync', 20, { confidence: 'low', last_event_at: WAKE_UNIX + 4 }), txg(15, 1)]);
		expect(byName(rows, 'ZFS txg sync').is_primary).toBe(true);
	});
});

describe('ties the evidence cannot separate', () => {
	const scrub = (s: number) =>
		attr({ process_name: 'ZFS scrub', source: 'zfs', confidence: 'high', dataset: null, ...at(s) });

	test('a same-second scrub and flush tie, whichever is listed first', () => {
		for (const rows of [run([scrub(2), txg(2)]), run([txg(2), scrub(2)])]) {
			expect(rows.filter(a => a.is_primary)).toHaveLength(1);
			expect(rows.filter(a => a.relation === 'tie')).toHaveLength(1);
		}
	});

	test('one program seen by two sensors is not a tie with itself', () => {
		const rows = run([
			read('middlewared', 4),
			attr({ process_name: 'middlewared', source: 'journal', score: undefined, ...at(4) }),
		]);
		expect(rows.some(a => a.relation === 'tie')).toBe(false);
	});

	test('a cause one second further out is no tie', () => {
		const rows = run([scrub(3), txg(2)]);
		expect(rows.some(a => a.relation === 'tie')).toBe(false);
	});

	test('a low-confidence responder never ties', () => {
		const rows = run([txg(2), attr({ process_name: 'r', confidence: 'low', ...at(2) })]);
		expect(rows.some(a => a.relation === 'tie')).toBe(false);
	});

	test('a relation from an earlier pass does not survive a re-run', () => {
		const first = run([scrub(2), txg(2)]);
		const again = run(first.filter(a => a.source === 'txg'));
		expect(again[0]!.relation).toBeUndefined();
	});
});
