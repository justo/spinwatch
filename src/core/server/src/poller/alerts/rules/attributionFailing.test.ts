import { describe, test, expect } from 'bun:test';
import { openMemoryDb } from '../../../db';
import type { AlertContext } from '../types';
import { attributionFailingRule } from './attributionFailing';

const NOW = 1_700_000_000;

function ctx(config: Record<string, string>): AlertContext {
	return { db: openMemoryDb(), config: { probe_last_contact: String(NOW - 10), ...config }, now: NOW };
}

describe('attributionFailingRule', () => {
	test('silent with no recorded failures', () => {
		expect(attributionFailingRule.evaluate(ctx({}))).toEqual([]);
	});

	test('silent below the consecutive-failure threshold', () => {
		const drafts = attributionFailingRule.evaluate(ctx({ attribution_failures: '{"journal":2}' }));
		expect(drafts).toEqual([]);
	});

	test('raises one warn per failing source at the threshold', () => {
		const drafts = attributionFailingRule.evaluate(
			ctx({ attribution_failures: '{"journal":3,"capture":5,"zfs":0,"txg":1}' }),
		);
		expect(drafts.map(d => d.key).sort()).toEqual(['capture', 'journal']);
		for (const d of drafts) expect(d.severity).toBe('warn');
	});

	test('detail carries the consecutive count', () => {
		const drafts = attributionFailingRule.evaluate(ctx({ attribution_failures: '{"capture":4}' }));
		expect(drafts[0]!.detail).toContain('4');
		expect(drafts[0]!.context).toEqual({ source: 'capture', consecutive_failures: 4 });
	});

	test('suppressed while probe contact is stale — probe_unreachable owns that story', () => {
		const stale = {
			db: openMemoryDb(),
			config: { attribution_failures: '{"capture":9}', probe_last_contact: String(NOW - 3600) },
			now: NOW,
		};
		expect(attributionFailingRule.evaluate(stale)).toEqual([]);
	});

	test('a counter stored before capture replaced file events raises nothing', () => {
		expect(attributionFailingRule.evaluate(ctx({ attribution_failures: '{"file":9}' }))).toEqual([]);
	});

	test('silent on malformed counter JSON rather than throwing', () => {
		expect(attributionFailingRule.evaluate(ctx({ attribution_failures: 'nope' }))).toEqual([]);
	});
});
