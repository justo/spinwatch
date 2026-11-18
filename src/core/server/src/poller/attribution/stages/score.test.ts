import { describe, expect, test } from 'bun:test';
import { causeScore, compositeScore } from './score';
import type { AttributionGroup, PipelineContext } from '../pipeline';

const WAKE_UNIX = 1_700_000_000;
const WINDOW = 60;
const ctx: PipelineContext = { wakeAt: new Date(WAKE_UNIX * 1000), windowSeconds: WINDOW, pool: 'tank' };

function group(over: Partial<AttributionGroup> = {}): AttributionGroup {
	return {
		process_name: 'x',
		rawProcess: 'x',
		container_id: '',
		container_name: '',
		pid: 1,
		dataset: null,
		readCount: 1,
		writeCount: 0,
		firstUnix: WAKE_UNIX,
		lastUnix: WAKE_UNIX,
		enrichmentSource: null,
		knownCause: null,
		identity: {} as AttributionGroup['identity'],
		...over,
	};
}

const at = (secondsBefore: number, over: Partial<AttributionGroup> = {}) =>
	compositeScore(group({ firstUnix: WAKE_UNIX - secondsBefore, lastUnix: WAKE_UNIX - secondsBefore, ...over }), ctx);

// Ordering only: the weights are unproven (#283) and will move.
describe('compositeScore', () => {
	test('timing alone: at the wake beats the window edge, which beats nothing', () => {
		expect(at(0)).toBeGreaterThan(at(30));
		expect(at(30)).toBeGreaterThan(at(WINDOW - 1));
		expect(at(WINDOW)).toBe(0);
	});

	test('the same timing scores higher for a write than a read', () => {
		expect(at(10, { writeCount: 3 })).toBeGreaterThan(at(10, { writeCount: 0 }));
	});

	test('the same timing scores higher inside the woken pool', () => {
		expect(at(10, { dataset: 'tank/media' })).toBeGreaterThan(at(10, { dataset: null }));
		expect(at(10, { dataset: 'tank/media' })).toBeGreaterThan(at(10, { dataset: 'pool2/apps' }));
	});

	test('a dataset matches on the pool name, not a prefix of it', () => {
		expect(at(10, { dataset: 'tank2/media' })).toBe(at(10, { dataset: null }));
	});

	test('timing outweighs a write and a dataset match combined', () => {
		expect(at(5)).toBeGreaterThan(at(40, { writeCount: 9, dataset: 'tank/media' }));
	});

	test('every signal together stays within 0..1', () => {
		const best = at(0, { writeCount: 9, dataset: 'tank/media' });
		expect(best).toBeGreaterThan(at(0));
		expect(best).toBeLessThanOrEqual(1);
	});

	test('a post-wake event scores 0 whatever else it has', () => {
		expect(at(-5)).toBe(0);
		expect(at(-5, { writeCount: 9, dataset: 'tank/media' })).toBe(0);
		expect(at(-1, { writeCount: 9, dataset: 'tank/media' })).toBeLessThan(at(WINDOW - 1));
	});
});

describe('causeScore', () => {
	const cause = (secondsBefore: number) =>
		causeScore(WAKE_UNIX - secondsBefore, WAKE_UNIX - secondsBefore, WAKE_UNIX, WINDOW);

	test('follows timing the way compositeScore does', () => {
		expect(cause(0)).toBeGreaterThan(cause(30));
		expect(cause(30)).toBeGreaterThan(cause(WINDOW - 1));
		expect(cause(WINDOW)).toBe(0);
	});

	test('is the file score with the write and dataset signals absent', () => {
		expect(cause(12)).toBeCloseTo(at(12), 10);
	});

	test('a write or a dataset match lifts a file event above a same-second non-file cause', () => {
		expect(at(5, { writeCount: 1 })).toBeGreaterThan(cause(5));
		expect(at(5, { dataset: 'tank/x' })).toBeGreaterThan(cause(5));
	});

	test('a cause entirely after the wake scores 0', () => {
		expect(causeScore(WAKE_UNIX + 2, WAKE_UNIX + 5, WAKE_UNIX, WINDOW)).toBe(0);
	});

	test('a window straddling the wake scores from its first event', () => {
		expect(causeScore(WAKE_UNIX - 10, WAKE_UNIX + 5, WAKE_UNIX, WINDOW)).toBe(cause(10));
	});

	test('a zero window does not produce NaN', () => {
		expect(causeScore(WAKE_UNIX, WAKE_UNIX, WAKE_UNIX, 0)).toBeGreaterThan(0);
		expect(causeScore(WAKE_UNIX - 1, WAKE_UNIX - 1, WAKE_UNIX, 0)).toBe(0);
	});
});
