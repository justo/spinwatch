import { describe, test, expect } from 'vitest';
import { causePath, parseDetailId, processPath } from './route';

describe('detail route ids', () => {
	test('a process is addressed by its identity', () => {
		expect(processPath(42)).toBe('/processes/42');
		expect(parseDetailId('42')).toEqual({ kind: 'process', id: 42 });
	});

	test('a cause is addressed by source and recorded name', () => {
		expect(causePath('zfs', 'ZFS scrub')).toBe('/processes/zfs:ZFS%20scrub');
		expect(parseDetailId('zfs:ZFS scrub')).toEqual({ kind: 'cause', source: 'zfs', name: 'ZFS scrub' });
	});

	test('a name carrying a slash survives the round trip', () => {
		// A journal daemon can be named after a path; encoding is what keeps the
		// name inside one route segment.
		const path = causePath('journal', 'unit/with/slashes');
		expect(path).toBe('/processes/journal:unit%2Fwith%2Fslashes');
		expect(parseDetailId('journal:unit%2Fwith%2Fslashes')).toEqual({
			kind: 'cause',
			source: 'journal',
			name: 'unit/with/slashes',
		});
	});

	test('a cause key cannot be mistaken for a process id, in either direction', () => {
		expect(parseDetailId('12abc')).toBeNull();
		expect(parseDetailId('bogus:thing')).toBeNull();
		expect(parseDetailId('zfs:')).toBeNull();
		expect(parseDetailId(undefined)).toBeNull();
	});

	test('a half-escaped name is taken literally rather than throwing', () => {
		expect(parseDetailId('journal:100%')).toEqual({ kind: 'cause', source: 'journal', name: '100%' });
	});
});
