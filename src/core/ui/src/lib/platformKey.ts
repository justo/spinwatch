import type { PlatformKey } from '../api';

// A week, because that is the shortest notice that still spans a weekend — the
// case #243 named, where a key dies on a Sunday and nobody is looking.
export const EXPIRY_WARNING_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

export type KeyExpiry = {
	at: Date;
	// Negative once it has passed. Rounded up, so "expires in 0 days" never
	// stands in for "expires in a few hours".
	daysLeft: number;
	expired: boolean;
	warn: boolean;
};

// Null is "nothing to say": no key, no expiry set, or a probe that could not
// read one. None of the three is a warning, so none of them is distinguished.
export function keyExpiry(key: PlatformKey | undefined, now: Date = new Date()): KeyExpiry | null {
	if (!key?.expires_at) return null;
	const at = new Date(key.expires_at);
	if (Number.isNaN(at.getTime())) return null;
	const daysLeft = Math.ceil((at.getTime() - now.getTime()) / DAY_MS);
	return { at, daysLeft, expired: daysLeft <= 0, warn: daysLeft <= EXPIRY_WARNING_DAYS };
}

export function expiryPhrase(expiry: KeyExpiry): string {
	if (expiry.expired) return 'has expired';
	if (expiry.daysLeft === 1) return 'expires tomorrow';
	return `expires in ${expiry.daysLeft} days`;
}
