import { describe, expect, test } from 'bun:test';
import { tierFingerprint } from './fingerprint';

const STATES = ['ACTIVE', 'IDLE_C', 'STANDBY_Y', 'STANDBY_Z'];
const base = [
	{ name: 'Foo NAS', match: '^FOO', states: { STANDBY_Y: { tier: 'sleep', note: 'spun down' } } },
	{ name: 'Generic', match: '.*' },
];

describe('tierFingerprint', () => {
	test('ignores what cannot move a tier', () => {
		const reworded = [
			{
				name: 'Foo NAS 2',
				match: '^FOO',
				notes: 'new prose',
				variants: [{ match: 'FOO1', wattage: { ACTIVE: 5 } }],
				states: { STANDBY_Y: { tier: 'sleep', note: 'reworded' } },
			},
			{ name: 'Fallback', match: '.*' },
		];
		expect(tierFingerprint(reworded, STATES)).toBe(tierFingerprint(base, STATES));
	});

	test('does not depend on the order states are written in', () => {
		const a = [{ match: 'x', states: { IDLE_C: { tier: 'low_power' }, STANDBY_Y: { tier: 'sleep' } } }];
		const b = [{ match: 'x', states: { STANDBY_Y: { tier: 'sleep' }, IDLE_C: { tier: 'low_power' } } }];
		expect(tierFingerprint(a, STATES)).toBe(tierFingerprint(b, STATES));
	});

	test.each([
		['a revised tier', [{ ...base[0], states: { STANDBY_Y: { tier: 'low_power' } } }, base[1]!]],
		['a changed match', [{ ...base[0], match: '^FOO2' }, base[1]!]],
		['a new entry', [{ match: '^BAR', states: { IDLE_C: { tier: 'spinning' } } }, ...base]],
		['a different order, since the first match wins', [base[1]!, base[0]!]],
	])('changes with %s', (_what, entries) => {
		expect(tierFingerprint(entries, STATES)).not.toBe(tierFingerprint(base, STATES));
	});

	test('changes when a shared default applies to another state', () => {
		expect(tierFingerprint(base, [...STATES, 'SLEEP'])).not.toBe(tierFingerprint(base, STATES));
	});
});
