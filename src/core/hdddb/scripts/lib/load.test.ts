import { expect, test } from 'bun:test';
import { typicalPower } from '../../src/typical';
import { extendFamilies } from './load';
import { type FamilyMatch, mergeFamilies } from './merge';

const upstream = [{ name: 'Desktop', match: 'OLD[12]' }];

test('additional literal models reuse the same power sample and retain upstream matching', () => {
	const extended = extendFamilies(upstream, { Desktop: ['NEW.1', 'NEW+2'] });
	const compile = (families: FamilyMatch[]) =>
		mergeFamilies(families, [
			{
				name_match: '^Desktop$',
				model_match: 'OLD1|NEW[.]1|NEW[+]2',
				variants: [{ match: '^(OLD1|NEW[.]1|NEW[+]2)$', wattage: { IDLE: 5 } }],
			},
		]).map(entry => entry.spec);
	const specs = compile(extended);
	const lookup = (model: string) => specs.find(spec => new RegExp(spec.match, 'i').test(model));
	expect(lookup('new.1')).toBe(lookup('OLD1'));
	expect(lookup('NEW+2')?.variants?.[0]?.wattage?.IDLE).toBe(5);
	expect(lookup('prefix OLD2')?.name).toBe('Desktop');
	for (const input of ['NEWx1', 'NEW.12', 'prefix NEW+2']) expect(lookup(input)).toBeUndefined();
	const samples = (entries: typeof specs) => typicalPower(entries.flatMap(spec => spec.variants ?? []));
	expect(samples(specs)).toEqual(samples(compile(upstream)));
	expect(samples(specs).variants).toBe(1);
});

test('additional models fail on stale families, ambiguous matches and invalid lists', () => {
	for (const invalid of [
		null,
		[],
		{ OldName: ['X'] },
		{ Desktop: [] },
		{ Desktop: 'X' },
		{ Desktop: [''] },
		{ Desktop: ['X', 'x'] },
		{ Desktop: ['old2'] },
	])
		expect(() => extendFamilies(upstream, invalid)).toThrow();
	expect(() => extendFamilies([...upstream, ...upstream], { Desktop: ['X'] })).toThrow();
	expect(() => extendFamilies(upstream, { Desktop: ['X'] }, [{ name: 'Local', match: '^X$' }])).toThrow();
});
