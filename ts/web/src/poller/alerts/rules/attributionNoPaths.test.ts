import { describe, test, expect } from 'bun:test';
import { openMemoryDb } from '../../../db';
import type { AlertContext } from '../types';
import { attributionNoPathsRule } from './attributionNoPaths';

const NOW = 1_700_000_000;

// Fresh probe contact by default so the rule isn't suppressed by the outage gate.
function ctx(config: Record<string, string>): AlertContext {
	return { db: openMemoryDb(), config: { probe_last_contact: String(NOW - 10), ...config }, now: NOW };
}

describe('attributionNoPathsRule', () => {
	test('silent before the loop has reported fatrace state', () => {
		expect(attributionNoPathsRule.evaluate(ctx({}))).toEqual([]);
	});

	test('silent when fatrace is disabled (null) — a setting, not a fault', () => {
		expect(attributionNoPathsRule.evaluate(ctx({ daemon_fatrace_paths: 'null' }))).toEqual([]);
	});

	test('silent when paths are present', () => {
		expect(attributionNoPathsRule.evaluate(ctx({ daemon_fatrace_paths: '["/mnt/pool2"]' }))).toEqual([]);
	});

	test('raises warn when fatrace is enabled with zero watched paths', () => {
		const drafts = attributionNoPathsRule.evaluate(ctx({ daemon_fatrace_paths: '[]' }));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe('paths');
		expect(drafts[0]!.severity).toBe('warn');
	});

	test('suppressed while probe contact is stale — empty paths are then a probe symptom', () => {
		const stale = {
			db: openMemoryDb(),
			config: { daemon_fatrace_paths: '[]', probe_last_contact: String(NOW - 3600) },
			now: NOW,
		};
		expect(attributionNoPathsRule.evaluate(stale)).toEqual([]);
	});

	test('silent on malformed config rather than throwing', () => {
		expect(attributionNoPathsRule.evaluate(ctx({ daemon_fatrace_paths: 'not json' }))).toEqual([]);
	});
});
