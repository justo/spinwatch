import { describe, test, expect } from 'bun:test';
import { StateTracker, hasNoReading, normalizePowerMode, isSleep } from './state-machine';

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

describe('hasNoReading', () => {
	test('UNREADABLE, UNSUPPORTED and UNKNOWN say nothing about the spindle', () => {
		expect(hasNoReading('UNREADABLE')).toBe(true);
		expect(hasNoReading('UNSUPPORTED')).toBe(true);
		expect(hasNoReading('UNKNOWN')).toBe(true);
	});
	test('raw text the poller would normalise to UNKNOWN is no reading either', () => {
		expect(hasNoReading('something smartctl never said')).toBe(true);
		expect(hasNoReading('ACTIVE or IDLE')).toBe(false);
	});
	test('power states are not no-reading states', () => {
		for (const s of ['ACTIVE', 'IDLE_C', 'STANDBY', 'SLEEP']) expect(hasNoReading(s)).toBe(false);
	});
});

describe('isSleep', () => {
	test('STANDBY, STANDBY_Z and SLEEP are sleep', () => {
		expect(isSleep('STANDBY')).toBe(true);
		expect(isSleep('STANDBY_Z')).toBe(true);
		expect(isSleep('SLEEP')).toBe(true);
	});
	test('spinning states are not sleep', () => {
		expect(isSleep('ACTIVE')).toBe(false);
		expect(isSleep('IDLE_A')).toBe(false);
		expect(isSleep('STANDBY_Y')).toBe(false);
	});
	test('UNSUPPORTED is not sleep', () => {
		expect(isSleep('UNSUPPORTED')).toBe(false);
	});
});

describe('StateTracker.swappedSerial', () => {
	test('first non-empty serial establishes the baseline, no swap', () => {
		const t = new StateTracker();
		expect(t.swappedSerial('/dev/sda', 'SERIAL_A')).toBe(false);
	});

	test('same serial on later ticks is not a swap', () => {
		const t = new StateTracker();
		t.swappedSerial('/dev/sda', 'SERIAL_A');
		expect(t.swappedSerial('/dev/sda', 'SERIAL_A')).toBe(false);
	});

	test('a different non-empty serial under the same path is a swap', () => {
		const t = new StateTracker();
		t.swappedSerial('/dev/sda', 'SERIAL_A');
		expect(t.swappedSerial('/dev/sda', 'SERIAL_B')).toBe(true);
	});

	test('empty serials never establish or trip the baseline', () => {
		const t = new StateTracker();
		// Drive asleep first (empty serial) — no baseline yet.
		expect(t.swappedSerial('/dev/sda', '')).toBe(false);
		// Wakes and reports its identity — establishes baseline, still no swap.
		expect(t.swappedSerial('/dev/sda', 'SERIAL_A')).toBe(false);
		// Back to sleep (empty) — not treated as a swap.
		expect(t.swappedSerial('/dev/sda', '')).toBe(false);
		// Same drive wakes again — still no swap.
		expect(t.swappedSerial('/dev/sda', 'SERIAL_A')).toBe(false);
	});

	test('the swap condition latches (baseline is not overwritten)', () => {
		const t = new StateTracker();
		t.swappedSerial('/dev/sda', 'SERIAL_A');
		expect(t.swappedSerial('/dev/sda', 'SERIAL_B')).toBe(true);
		// Still compared against the original baseline, so it keeps reporting a swap.
		expect(t.swappedSerial('/dev/sda', 'SERIAL_B')).toBe(true);
	});

	test('forget clears the serial baseline so a path can be re-fingerprinted', () => {
		const t = new StateTracker();
		t.swappedSerial('/dev/sda', 'SERIAL_A');
		t.forget('/dev/sda');
		// After forget, the next serial is a fresh baseline rather than a swap.
		expect(t.swappedSerial('/dev/sda', 'SERIAL_B')).toBe(false);
	});

	test('baselines are tracked per device path independently', () => {
		const t = new StateTracker();
		t.swappedSerial('/dev/sda', 'SERIAL_A');
		t.swappedSerial('/dev/sdb', 'SERIAL_B');
		expect(t.swappedSerial('/dev/sda', 'SERIAL_A')).toBe(false);
		expect(t.swappedSerial('/dev/sdb', 'SERIAL_B')).toBe(false);
		// A genuine swap on one path doesn't affect the other.
		expect(t.swappedSerial('/dev/sda', 'SERIAL_X')).toBe(true);
		expect(t.swappedSerial('/dev/sdb', 'SERIAL_B')).toBe(false);
	});
});

test('unknown CHECK POWER MODE bytes survive tracking and remain no reading', () => {
	expect(normalizePowerMode(' unknown 0x7F ')).toBe('UNKNOWN 0x7f');
	expect(hasNoReading('UNKNOWN 0x7f')).toBe(true);
	const tracker = new StateTracker();
	tracker.observe('/dev/sda', 'STANDBY', new Date(0));
	expect(tracker.observe('/dev/sda', 'UNKNOWN 0x7f', new Date(1000))?.to).toBe('UNKNOWN 0x7f');
	expect(tracker.observe('/dev/sda', 'UNKNOWN 0x7e', new Date(2000))?.from).toBe('UNKNOWN 0x7f');
});
