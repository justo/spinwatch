import { describe, expect, test } from 'bun:test';
import { selectPrimary } from './selectPrimary';
import type { WakeAttribution } from '../../../db';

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
		read_count: 0,
		write_count: 0,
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

	test('score breaks an exact tie', () => {
		const winner = primaryOf([
			attr({ process_name: 'weaker', last_event_at: WAKE_UNIX - 3, score: 0.2 }),
			attr({ process_name: 'stronger', last_event_at: WAKE_UNIX - 3, score: 0.9 }),
		]);
		expect(winner?.process_name).toBe('stronger');
	});

	test('all-low leaves no primary rather than picking a responder', () => {
		const rows = selectPrimary([attr({ confidence: 'low' }), attr({ confidence: 'low' })], { wakeAt: WAKE });
		expect(rows.some(a => a.is_primary)).toBe(false);
	});
});
