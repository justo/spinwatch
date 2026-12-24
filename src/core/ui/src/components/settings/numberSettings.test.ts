import { describe, expect, test } from 'vitest';
import { formatNumber, NUMBER_KEYS, NUMBER_SETTINGS, numberHint, parseNumber } from './numberSettings';

describe('parseNumber', () => {
	test.each([
		['60', '60'],
		['060', '60'],
		['600', '600'], // past the stepper's 300, but the server takes it
		['1e3', '1000'],
		['', null],
		['0', null],
		['-5', null],
		['2.5', null],
		['86401', null],
	])('poll interval %j → %j', (raw, stored) => {
		expect(parseNumber('poll_interval_seconds', raw)).toBe(stored);
	});

	test('0 means forever where the server allows it, and platter I/O is kept a year at most', () => {
		expect(parseNumber('retention_days', '0')).toBe('0');
		expect(parseNumber('platter_io_retention_days', '0')).toBeNull();
		expect(parseNumber('platter_io_retention_days', '366')).toBeNull();
		// The server refuses more than nine digits.
		expect(parseNumber('retention_days', '1000000000')).toBeNull();
	});

	test('every fallback is a value that can be saved', () => {
		for (const key of NUMBER_KEYS) {
			expect(parseNumber(key, NUMBER_SETTINGS[key].fallback)).toBe(NUMBER_SETTINGS[key].fallback);
		}
	});
});

test('hints name the limits, and values read as a person would say them', () => {
	expect(numberHint('session_gap_seconds')).toBe('Enter a whole number, 1 or more');
	expect(numberHint('platter_io_retention_days')).toBe('Enter a whole number from 1 to 365');
	expect(formatNumber('retention_days', '0')).toBe('forever');
	expect(formatNumber('retention_days', '1')).toBe('1 day');
	expect(formatNumber('epc_recheck_hours', '6')).toBe('6 hours');
});
