import { describe, expect, test } from 'bun:test';
import { ENTRY_DESCRIPTION } from './spindown/script';
import { REMEDY_TAG_PREFIX, remedyTag, taggedRemedy } from '@spinwatch/shared';

describe('remedy tags', () => {
	test('a tag is the prefix and the remedy id', () => {
		expect(remedyTag('truenas-spindown')).toBe('SpinWatch:truenas-spindown');
		expect(remedyTag('truenas-spindown').startsWith(REMEDY_TAG_PREFIX)).toBe(true);
	});

	const cases: [string | null | undefined, string | null][] = [
		['SpinWatch:truenas-spindown lets HDDs spin down (NAS-137887)', 'truenas-spindown'],
		['SpinWatch:truenas-spindown', 'truenas-spindown'],
		['  SpinWatch:truenas-spindown trailing', 'truenas-spindown'],
		['SpinWatch:', null],
		['SpinWatch: truenas-spindown', null],
		['spinwatch:truenas-spindown', null],
		['My own job mentioning SpinWatch:truenas-spindown', null],
		['SpinWatch spin-down workaround', null],
		['', null],
		[null, null],
		[undefined, null],
	];
	for (const [text, want] of cases) {
		test(`${JSON.stringify(text)} → ${want}`, () => expect(taggedRemedy(text)).toBe(want));
	}

	test('the DIY description is tagged and fits an init script comment (255 chars)', () => {
		expect(taggedRemedy(ENTRY_DESCRIPTION)).toBe('truenas-spindown');
		expect(ENTRY_DESCRIPTION.length).toBeLessThanOrEqual(255);
	});
});
