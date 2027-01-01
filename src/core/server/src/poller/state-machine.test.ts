import { describe, test, expect } from 'bun:test';
import { StateTracker, normalizePowerMode } from './state-machine';

describe('normalizePowerMode', () => {
	test('maps legacy "ACTIVE or IDLE" to ACTIVE', () => {
		expect(normalizePowerMode('ACTIVE or IDLE')).toBe('ACTIVE');
	});
	test('passes known states through (upper-cased)', () => {
		expect(normalizePowerMode('idle_a')).toBe('IDLE_A');
		expect(normalizePowerMode('STANDBY_Z')).toBe('STANDBY_Z');
	});
	test('maps unrecognised strings to UNKNOWN', () => {
		expect(normalizePowerMode('flying')).toBe('UNKNOWN');
	});
	test('keeps UNREADABLE and UNSUPPORTED rather than folding them into UNKNOWN', () => {
		expect(normalizePowerMode('UNREADABLE')).toBe('UNREADABLE');
		expect(normalizePowerMode('unsupported')).toBe('UNSUPPORTED');
	});
});

test('unknown CHECK POWER MODE bytes survive tracking', () => {
	expect(normalizePowerMode(' unknown 0x7F ')).toBe('UNKNOWN 0x7f');
	const tracker = new StateTracker();
	tracker.observe('/dev/sda', 'STANDBY', new Date(0));
	expect(tracker.observe('/dev/sda', 'UNKNOWN 0x7f', new Date(1000))?.to).toBe('UNKNOWN 0x7f');
	expect(tracker.observe('/dev/sda', 'UNKNOWN 0x7e', new Date(2000))?.from).toBe('UNKNOWN 0x7f');
});
