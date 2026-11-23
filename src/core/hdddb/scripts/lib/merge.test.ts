import { expect, test } from 'bun:test';
import { type FamilyMatch, mergeFamilies, type Overlay } from './merge';

const upstream = [
	{ name: 'Legacy', match: 'WDC WD...?AA(-.*)?' },
	{ name: 'Desktop', match: 'WDC WD80EAAZ-.+' },
];
const overlays: Overlay[] = [
	{ name_match: '^Desktop$', model_match: 'WDC WD(80EAAZ|100EAGZ)-.+', variants: [{ match: '.*', rpm: 7200 }] },
	{ name_match: '^Desktop$', power_mgmt: 'unknown' },
];
const local = [{ name: 'Desktop', match: '^WDC WD(80EAAZ|100EAGZ)-.+$' }];
const lookup = (entries: ReturnType<typeof mergeFamilies>, model: string) =>
	entries.find(entry => new RegExp(entry.spec.match, 'i').test(model));

test('explicit local corrections beat prefix collisions and add only documented models', () => {
	const entries = mergeFamilies(upstream, overlays, local);
	expect(lookup(entries, 'WDC WD80EAAZ-example')?.overlay).toBe(overlays[0]);
	expect(lookup(entries, 'wdc wd100eagz-example')?.overlay).toBe(overlays[0]);
	expect(lookup(entries, 'WDC WD20EAA-example')?.spec.name).toBe('Legacy');
	expect(lookup(entries, 'WDC WD120EAGZ-example')).toBeUndefined();
	expect(lookup(entries, 'prefix WDC WD100EAGZ-example')).toBeUndefined();
	expect(lookup(entries, 'WDC WD100EAGZ')).toBeUndefined();
	expect(entries.map(entry => entry.spec)).not.toContainEqual(expect.objectContaining({ name_match: '^Desktop$' }));
});

test('overlay scopes still intersect local matches, leaving unmatched models at family defaults', () => {
	const entries = mergeFamilies(upstream, overlays, [{ name: 'Desktop', match: '^WDC WD(80EAAZ|120EAGZ)-.+$' }]);
	expect(lookup(entries, 'WDC WD120EAGZ-example')?.spec).toMatchObject({ name: 'Desktop', power_mgmt: 'unknown' });
	expect(lookup(entries, 'WDC WD120EAGZ-example')?.spec.variants).toBeUndefined();
	expect(lookup(entries, 'WDC WD100EAGZ-example')).toBeUndefined();
});

test('upstream refreshes retain local corrections and a correction can be removed once upstream suffices', () => {
	const refreshed = [{ name: 'Desktop', match: 'WDC WD(80EAAZ|100EAGZ)-.+' }];
	for (const rules of [local, []]) {
		const entries = mergeFamilies(refreshed, overlays, rules);
		expect(lookup(entries, 'WDC WD100EAGZ-example')?.overlay).toBe(overlays[0]);
	}
	expect(lookup(mergeFamilies(upstream, overlays), 'WDC WD80EAAZ-example')?.spec.name).toBe('Legacy');
});

test('local matching fails on upstream renames, unanchored/invalid regexes and misplaced power data', () => {
	for (const rule of [
		{ name: 'Renamed', match: '^X$' },
		{ name: 'Desktop', match: 'X' },
		{ name: 'Desktop', match: '^[$' },
		{ name: 'Desktop', match: '^X$', states: {} },
		{ name: 'Renamed', match: '^X$', local_family: 'true' },
	])
		expect(() => mergeFamilies(upstream, overlays, [rule as FamilyMatch])).toThrow();
});

test('local alternatives cannot accidentally create partial matches', () => {
	const entries = mergeFamilies(upstream, [], [{ name: 'Desktop', match: '^DRIVE1|DRIVE2$' }]);
	expect(lookup(entries, 'DRIVE1')?.spec.name).toBe('Desktop');
	expect(lookup(entries, 'DRIVE2')?.spec.name).toBe('Desktop');
	expect(lookup(entries, 'DRIVE1extra')).toBeUndefined();
	expect(lookup(entries, 'extraDRIVE2')).toBeUndefined();
});
