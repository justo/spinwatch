import { describe, test, expect } from 'vitest';
import { keyExpiry, expiryPhrase, EXPIRY_WARNING_DAYS } from './platformKey';

const NOW = new Date('2026-09-06T00:00:00Z');
const inDays = (n: number) => new Date(NOW.getTime() + n * 24 * 60 * 60 * 1000).toISOString();

describe('keyExpiry (#243)', () => {
	test('says nothing when there is nothing to say', () => {
		expect(keyExpiry(undefined, NOW)).toBeNull();
		// A key with no expiry set, and a probe that could not read one, are the
		// same answer — neither is a warning.
		expect(keyExpiry({}, NOW)).toBeNull();
		expect(keyExpiry({ revoked: false }, NOW)).toBeNull();
	});

	test('an unparseable timestamp is silence, not a crash', () => {
		expect(keyExpiry({ expires_at: 'not a date' }, NOW)).toBeNull();
	});

	test('warns inside the window and stays quiet outside it', () => {
		expect(keyExpiry({ expires_at: inDays(3) }, NOW)?.warn).toBe(true);
		expect(keyExpiry({ expires_at: inDays(EXPIRY_WARNING_DAYS) }, NOW)?.warn).toBe(true);
		expect(keyExpiry({ expires_at: inDays(30) }, NOW)?.warn).toBe(false);
	});

	test('an expired key is expired, not "in 0 days"', () => {
		const past = keyExpiry({ expires_at: inDays(-2) }, NOW);
		expect(past?.expired).toBe(true);
		expect(past?.warn).toBe(true);
		expect(expiryPhrase(past!)).toBe('has expired');
	});

	test('rounds up, so hours left never reads as zero days', () => {
		const soon = keyExpiry({ expires_at: new Date(NOW.getTime() + 60 * 60 * 1000).toISOString() }, NOW);
		expect(soon?.daysLeft).toBe(1);
		expect(expiryPhrase(soon!)).toBe('expires tomorrow');
	});

	test('phrases the plural case in days', () => {
		expect(expiryPhrase(keyExpiry({ expires_at: inDays(5) }, NOW)!)).toBe('expires in 5 days');
	});
});
