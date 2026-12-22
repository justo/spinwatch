import { describe, test, expect } from 'bun:test';
import { txgDetail } from './txg';

describe('txgDetail', () => {
	test('names the latest txg, the bytes flushed and the sync count', () => {
		expect(txgDetail(102, 786_432, 3)).toBe('txg 102 · 768 KiB flushed (3 syncs)');
	});

	test('omits the sync count for a single txg', () => {
		expect(txgDetail(300, 2048, 1)).toBe('txg 300 · 2.0 KiB flushed');
		expect(txgDetail(301, 512, 1)).toBe('txg 301 · 512 B flushed');
		expect(txgDetail(402, 1_343_488, 2)).toBe('txg 402 · 1.3 MiB flushed (2 syncs)');
	});
});
