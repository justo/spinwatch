import { expect, test } from 'bun:test';
import { wakeProgress } from './wakeProgress';

const drive = { device: 'sda', model: '', serial: '', pool: 'tank', state: 'ACTIVE', checked_at: 100_800 };
const session = { pool: 'tank', started_at: 100, ended_at: 100 };

test('the first full check after the start settles a new session without waiting for it to close', () => {
	const check = wakeProgress(
		[drive, { ...drive, device: 'sdb', checked_at: 102_000 }, { ...drive, pool: 'pool2', checked_at: 101_000 }],
		105_000,
		[],
		new Map(),
	);
	expect(check(session)).toBe('power');
	expect(check({ ...session, woke_disk: 1 })).toBeUndefined();
	expect(check({ ...session, pool: 'pool2' })).toBeUndefined();
	expect(check({ ...session, started_at: 99, ended_at: 105 })).toBeUndefined();
	expect(wakeProgress([{ ...drive, checked_at: 101_000 }], 102_000, [], new Map())(session)).toBeUndefined();
});

test('a missed check or pending identity keeps the last standby boundary', () => {
	for (const prior of [
		{ at: 98_000, missedOnce: true },
		{ at: 98_000, awaitingSerialAt: 102_000 },
	]) {
		const check = wakeProgress([{ ...drive, checked_at: undefined }], 105_000, [], new Map([['sda', prior]]));
		expect(check(session)).toBe('power');
	}
});

test('an unidentified path holds the last standby or the first unconfirmed check', () => {
	const pending = new Map([['sda', { readings: [{ drive, now: new Date(100_800) }] }]]);
	const next = [{ ...drive, checked_at: 105_000 }];
	expect(wakeProgress(next, 105_000, [], new Map(), pending)(session)).toBe('power');
	const standby = new Map([['sda', { at: 98_000 }]]);
	expect(wakeProgress(next, 105_000, [], standby, pending)({ ...session, started_at: 99 })).toBe('power');
});

test('a correction in flight keeps only nearby sessions in the affected pool pending', () => {
	const retries = [{ pool: 'tank', bracket: { from: 98_000, to: 101_000 } }];
	const drives = [{ ...drive, checked_at: 110_000 }];
	const check = wakeProgress(drives, 110_000, retries, new Map());
	retries.splice(0);
	expect(check(session)).toBe('evidence');
	expect(check({ ...session, woke_disk: 1 })).toBeUndefined();
	expect(check({ ...session, pool: 'pool2' })).toBeUndefined();
	expect(check({ ...session, started_at: 85, ended_at: 87 })).toBeUndefined();
	expect(check({ ...session, started_at: 102, ended_at: 102 })).toBeUndefined();
	expect(wakeProgress(drives, 110_000, retries, new Map())(session)).toBeUndefined();
});
