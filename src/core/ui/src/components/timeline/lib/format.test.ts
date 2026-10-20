import { describe, it, expect } from 'vitest';
import { fmtDur } from './format';
import { MIN, HOUR, DAY } from './timeWindow';

describe('fmtDur', () => {
	it('renders sub-hour spans in minutes', () => {
		expect(fmtDur(42 * MIN)).toBe('42m');
		expect(fmtDur(0)).toBe('0s');
		expect(fmtDur(12_400)).toBe('12s');
		expect(fmtDur(59_600)).toBe('1m');
	});
	it('renders whole and partial hours', () => {
		expect(fmtDur(3 * HOUR)).toBe('3h');
		expect(fmtDur(7 * HOUR + 20 * MIN)).toBe('7h 20m');
	});
	it('renders whole and partial days', () => {
		expect(fmtDur(2 * DAY)).toBe('2d');
		expect(fmtDur(2 * DAY + 5 * HOUR)).toBe('2d 5h');
	});
	it('renders null as a dash', () => {
		expect(fmtDur(null)).toBe('—');
	});
});
