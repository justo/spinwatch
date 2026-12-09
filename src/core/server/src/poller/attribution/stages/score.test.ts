import { describe, expect, test } from 'bun:test';
import { compositeScore } from './score';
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
		readSeconds: 1,
		writeSeconds: 0,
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
		expect(at(10, { writeSeconds: 3 })).toBeGreaterThan(at(10, { writeSeconds: 0 }));
	});

	test('the same timing scores higher inside the woken pool', () => {
		expect(at(10, { dataset: 'tank/media' })).toBeGreaterThan(at(10, { dataset: null }));
		expect(at(10, { dataset: 'tank/media' })).toBeGreaterThan(at(10, { dataset: 'pool2/apps' }));
	});

	test('a dataset matches on the pool name, not a prefix of it', () => {
		expect(at(10, { dataset: 'tank2/media' })).toBe(at(10, { dataset: null }));
	});

	test('timing outweighs a write and a dataset match combined', () => {
		expect(at(5)).toBeGreaterThan(at(40, { writeSeconds: 9, dataset: 'tank/media' }));
	});

	test('every signal together stays within 0..1', () => {
		const best = at(0, { writeSeconds: 9, dataset: 'tank/media' });
		expect(best).toBeGreaterThan(at(0));
		expect(best).toBeLessThanOrEqual(1);
	});

	test('a post-wake event scores 0 whatever else it has', () => {
		expect(at(-5)).toBe(0);
		expect(at(-5, { writeSeconds: 9, dataset: 'tank/media' })).toBe(0);
		expect(at(-1, { writeSeconds: 9, dataset: 'tank/media' })).toBeLessThan(at(WINDOW - 1));
	});
});
