import { describe, expect, test } from 'vitest';
import { withKeys } from './LogViewer';

describe('withKeys (#528)', () => {
	const line = (time: number, msg: string) => ({ time, level: 'INFO', msg, source: 'core' as const });

	test('a line keeps its key when older lines leave the window', () => {
		const before = withKeys([line(1, 'a'), line(2, 'b'), line(2, 'b')]);
		const after = withKeys([line(2, 'b'), line(2, 'b'), line(3, 'c')]);
		expect(after.slice(0, 2).map(r => r.key)).toEqual(before.slice(1).map(r => r.key));
	});

	test('identical lines get distinct keys', () => {
		const keys = withKeys([line(1, 'a'), line(1, 'a')]).map(r => r.key);
		expect(new Set(keys).size).toBe(2);
	});
});
