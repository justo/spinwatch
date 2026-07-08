import { describe, test, expect } from 'bun:test';
import { openMemoryDb } from '../../../db';
import type { AlertContext } from '../types';
import { probeUnreachableRule } from './probeUnreachable';

const NOW = 1_700_000_000;

function ctx(config: Record<string, string>): AlertContext {
	return { db: openMemoryDb(), config, now: NOW };
}

describe('probeUnreachableRule', () => {
	test('silent when the probe has never been contacted (startup wait)', () => {
		expect(probeUnreachableRule.evaluate(ctx({}))).toEqual([]);
	});

	test('silent while contact is fresh', () => {
		const drafts = probeUnreachableRule.evaluate(ctx({ probe_last_contact: String(NOW - 30) }));
		expect(drafts).toEqual([]);
	});

	test('raises critical once contact is stale past the grace window', () => {
		const drafts = probeUnreachableRule.evaluate(ctx({ probe_last_contact: String(NOW - 600) }));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe('probe');
		expect(drafts[0]!.severity).toBe('critical');
		expect(drafts[0]!.context).toEqual({ last_contact: NOW - 600 });
	});

	test('grace scales with the configured poll interval', () => {
		// 120s interval → 360s grace; 300s stale is still within it.
		const cfg = { probe_last_contact: String(NOW - 300), poll_interval_seconds: '120' };
		expect(probeUnreachableRule.evaluate(ctx(cfg))).toEqual([]);
		expect(probeUnreachableRule.evaluate(ctx({ ...cfg, probe_last_contact: String(NOW - 400) }))).toHaveLength(1);
	});

	test('grace never drops below the floor even with a tiny poll interval', () => {
		// 5s interval would give 15s grace; the 90s floor must hold.
		const cfg = { probe_last_contact: String(NOW - 60), poll_interval_seconds: '5' };
		expect(probeUnreachableRule.evaluate(ctx(cfg))).toEqual([]);
	});

	test('detail is stable across passes so an ongoing outage is idempotent', () => {
		const a = probeUnreachableRule.evaluate(ctx({ probe_last_contact: String(NOW - 600) }));
		const b = probeUnreachableRule.evaluate({ ...ctx({ probe_last_contact: String(NOW - 600) }), now: NOW + 300 });
		expect(a[0]!.detail).toBe(b[0]!.detail);
	});
});
