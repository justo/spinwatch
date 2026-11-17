import { createHash } from 'crypto';
import { defaultPowerTier } from '@spinwatch/shared';

type TierEntry = { match?: unknown; states?: unknown };

// Only what decides a stored tier: entry order, each match and its state→tier map, and the shared
// defaults. Names, notes, wattage and variants are left out so they never trigger a re-derive (#512).
export function tierFingerprint(entries: TierEntry[], states: Iterable<string>): string {
	const defaults = [...states].sort().map(state => [state, defaultPowerTier(state) ?? null]);
	const decided = entries.map(entry => [
		entry.match,
		Object.entries((entry.states ?? {}) as Record<string, { tier: string }>)
			.map(([state, value]) => [state, value.tier])
			.sort(([a], [b]) => (a! < b! ? -1 : 1)),
	]);
	return createHash('sha256')
		.update(JSON.stringify([defaults, decided]))
		.digest('hex')
		.slice(0, 16);
}
