// Non-file causes carry a score (#299) so a tie is settled by the evidence, not
// by the order the sources are concatenated in.

import { describe, expect, test } from 'bun:test';
import { buildAttributions, selectPrimary } from '../index';
import { buildJournalAttributions } from './journal';
import { buildSnapshotAttributions } from './snapshot';
import { buildTxgAttributions } from './txg';
import { buildZfsAttributions } from './zfs';
import type { WakeAttribution } from '../../../db';
import type { ProbeEvent } from '../../probe-client';

const WAKE = new Date('2026-06-09T12:00:00Z');
const WAKE_UNIX = Math.floor(WAKE.getTime() / 1000);
const WINDOW = 60;
const iso = (offsetSec: number) => new Date((WAKE_UNIX + offsetSec) * 1000).toISOString();

const txg = (offsetSec: number) =>
	buildTxgAttributions([{ pool: 'tank', txg: 7, ndirty: 1, nwritten: 1, at: iso(offsetSec) }], WAKE, 'tank', WINDOW);
const scrub = (offsetSec: number) =>
	buildZfsAttributions([{ pool: 'tank', kind: 'scrub', at: iso(offsetSec) }], WAKE, 'tank', WINDOW);
const journal = (offsetSec: number) =>
	buildJournalAttributions(
		[{ at: iso(offsetSec), unit: 'foo.service', comm: 'foo', pid: 5, message: 'hello' }],
		WAKE,
		'tank',
		WINDOW,
	);
const snapshot = (offsetSec: number) =>
	buildSnapshotAttributions(
		[
			{
				pool: 'tank',
				op: 'create',
				dataset: 'tank/a',
				names: ['s1'],
				count: 1,
				start: iso(offsetSec),
				end: iso(offsetSec),
			},
		],
		WAKE,
		'tank',
		WINDOW,
	);
const file = (offsetSec: number, op: 'read' | 'write' = 'read') => {
	const ev: ProbeEvent = { process: 'smbd', pid: 9, path: '/mnt/tank/x', op, at: iso(offsetSec) };
	return buildAttributions([ev], WAKE, WINDOW, 'tank');
};

const builders = [
	['txg', txg],
	['zfs', scrub],
	['journal', journal],
	['snapshot', snapshot],
] as const;

describe('non-file causes carry a score', () => {
	test.each(builders)('%s scores in 0..1 and falls as the cause recedes from the wake', (_name, build) => {
		const near = build(-1)[0]!.score!;
		const far = build(-40)[0]!.score!;
		expect(near).toBeGreaterThan(far);
		expect(far).toBeGreaterThan(0);
		expect(near).toBeLessThanOrEqual(1);
	});

	test.each(builders)('%s seen only after the wake scores 0', (_name, build) => {
		expect(build(5)[0]!.score).toBe(0);
	});

	test('without a window the builders leave the score unset', () => {
		const [a] = buildTxgAttributions([{ pool: 'tank', txg: 1, ndirty: 1, nwritten: 1, at: iso(-1) }], WAKE, 'tank');
		expect(a!.score).toBeUndefined();
	});
});

describe('same-second ties', () => {
	const primary = (rows: WakeAttribution[]) => selectPrimary(rows, { wakeAt: WAKE }).find(a => a.is_primary)!;

	test('a file write beats a same-second txg flush whichever source is listed first', () => {
		const f = file(-3, 'write');
		expect(primary([...txg(-3), ...f]).source).toBe('file');
		expect(primary([...f, ...txg(-3)]).source).toBe('file');
	});

	test('a file read with no resolved dataset scores level with a same-second txg', () => {
		expect(file(-3, 'read')[0]!.score).toBeCloseTo(txg(-3)[0]!.score!, 10);
	});

	test('among non-file causes the one closer to the wake wins whichever is listed first', () => {
		const near = scrub(-2);
		const far = txg(-9);
		expect(primary([...far, ...near]).source).toBe('zfs');
		expect(primary([...near, ...far]).source).toBe('zfs');
	});

	test('a cause seen before the wake beats one at the same distance seen only after', () => {
		expect(primary([...scrub(2), ...txg(-2)]).source).toBe('txg');
	});
});
