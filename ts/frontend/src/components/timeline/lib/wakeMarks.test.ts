import { describe, it, expect } from 'vitest';
import type { TimelineWakeEvent } from '@spinwatch/shared';
import { makeScale } from './timeWindow';
import { wakeMarks, WAKE_DOT_PX, WAKE_GAP_PX } from './wakeMarks';

const win = { start: 0, end: 100 };
const scale = makeScale(win, 100); // 1px = 1 time unit

const wake = (
	at: number,
	waker = 'foobar',
	confidence: TimelineWakeEvent['confidence'] = 'high',
): TimelineWakeEvent => ({
	at,
	waker,
	confidence,
});

describe('wakeMarks', () => {
	it('places one dot per wake when they are far enough apart', () => {
		const marks = wakeMarks([wake(20), wake(60)], win, scale);
		expect(marks.map(m => m.x)).toEqual([20, 60]);
		expect(marks.every(m => m.items.length === 1)).toBe(true);
	});

	it('drops wakes outside the window rather than pinning them to an edge', () => {
		const marks = wakeMarks([wake(-50), wake(40), wake(500)], win, scale);
		expect(marks).toHaveLength(1);
		expect(marks[0].x).toBe(40);
	});

	it('folds pixel-adjacent wakes into one dot, earliest first', () => {
		const marks = wakeMarks([wake(30, 'cron'), wake(32, 'smbd'), wake(34, 'rsync')], win, scale);
		expect(marks).toHaveLength(1);
		expect(marks[0].items.map(w => w.waker)).toEqual(['cron', 'smbd', 'rsync']);
	});

	it('orders unsorted input before folding', () => {
		const marks = wakeMarks([wake(80), wake(10), wake(45)], win, scale);
		expect(marks.map(m => m.x)).toEqual([10, 45, 80]);
	});

	// The point of folding: paint cost tracks track width, not wake count.
	it('bounds the dot count by width however dense the wakes', () => {
		const swarm = Array.from({ length: 5000 }, (_, i) => wake(i / 50));
		const marks = wakeMarks(swarm, win, scale);
		expect(marks.length).toBeLessThanOrEqual(Math.ceil(100 / (WAKE_DOT_PX + WAKE_GAP_PX)) + 1);
		expect(marks.reduce((n, m) => n + m.items.length, 0)).toBe(5000);
	});
});
