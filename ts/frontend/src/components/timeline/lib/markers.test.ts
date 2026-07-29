import { describe, it, expect } from 'vitest';
import type { TimelineWakeEvent } from '@spinwatch/shared';
import { quantizeMarkers } from './markers';

const win = { start: 0, end: 1000 };
const wake = (at: number, waker = 'foobar', confidence: TimelineWakeEvent['confidence'] = 'low') => ({
	at,
	waker,
	confidence,
});

describe('quantizeMarkers', () => {
	it('keeps well-separated wakes as separate columns', () => {
		const cols = quantizeMarkers([wake(100), wake(500), wake(900)], win, 1000);
		expect(cols).toHaveLength(3);
		expect(cols.every(c => c.count === 1)).toBe(true);
	});

	it('folds wakes sharing a column into one marker that counts them', () => {
		const cols = quantizeMarkers([wake(500), wake(501), wake(502)], win, 1000, 6);
		expect(cols).toHaveLength(1);
		expect(cols[0].count).toBe(3);
	});

	it('takes the column brightness from its most confident wake', () => {
		const cols = quantizeMarkers([wake(500, 'a', 'low'), wake(501, 'b', 'high')], win, 1000, 6);
		expect(cols[0].confidence).toBe('high');
		expect(cols[0].wakers).toEqual(['a', 'b']);
	});

	it('bounds the marker count by paint width, not wake count', () => {
		const many = Array.from({ length: 4000 }, (_, i) => wake((i / 4000) * 1000));
		const cols = quantizeMarkers(many, win, 300, 3);
		expect(cols.length).toBeLessThanOrEqual(100);
		expect(cols.reduce((n, c) => n + c.count, 0)).toBe(4000);
	});

	it('ignores wakes outside the window and returns columns left to right', () => {
		const cols = quantizeMarkers([wake(-50), wake(2000), wake(800), wake(200)], win, 1000);
		expect(cols.map(c => c.count)).toEqual([1, 1]);
		expect(cols[0].x).toBeLessThan(cols[1].x);
	});
});
