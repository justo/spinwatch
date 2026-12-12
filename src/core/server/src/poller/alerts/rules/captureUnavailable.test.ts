import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { ProbeInfo } from '../../probe-client';
import { getConfig, openMemoryDb, raiseAlert } from '../../../db';
import { listAlerts } from '../../../db/queries/alerts';
import { stampCaptureStatus } from '../../../db/queries/captureCoverage';
import { upsertConfig } from '../../../db/queries/config';
import { stampProbeContact } from '../../../db/queries/probeSensors';
import { runAlertRules } from '../engine';
import { CAPTURE_START_GRACE_FLOOR_SECONDS, captureUnavailableRule } from './captureUnavailable';
import { probeUnreachableRule } from './probeUnreachable';

let db: ReturnType<typeof openMemoryDb>;
const now = 1_800_000_000;
beforeEach(() => {
	db = openMemoryDb();
	upsertConfig(db, { poll_interval_seconds: '300' });
	stampProbeContact(db, now, undefined);
});
afterEach(() => db.close());

const sample = (c: NonNullable<ProbeInfo['capture']>, at = now) => {
	stampProbeContact(db, at, undefined);
	stampCaptureStatus(db, { capture: c }, at);
};
const evaluate = (at = now) =>
	captureUnavailableRule.evaluate({ db, config: getConfig(db) as Record<string, string>, now: at });
const run = (at: number) => runAlertRules(db, { rules: [captureUnavailableRule], now: at });

test('raises at once when capture is unavailable, carrying the reason', () => {
	sample({ state: 'unavailable', since_ms: now * 1000, reason: 'attach: example failure' });
	expect(evaluate()).toEqual([
		expect.objectContaining({
			key: 'capture',
			severity: 'warn',
			title: 'Activity capture unavailable',
			detail: expect.stringContaining('attach: example failure'),
		}),
	]);
});

test('one early boot sample never reads as stuck, however long until the next /info', () => {
	sample({ state: 'starting', since_ms: (now - 5) * 1000, reason: 'eBPF waiting for monitored pool discovery' });
	expect(evaluate(now + 299)).toEqual([]);
});

test('raises once a sample itself shows starting for the whole grace', () => {
	upsertConfig(db, { poll_interval_seconds: '30' });
	const since = now - 5;
	sample({ state: 'starting', since_ms: since * 1000, reason: 'eBPF waiting for monitored pool discovery' });
	sample({ state: 'starting', since_ms: since * 1000 }, since + CAPTURE_START_GRACE_FLOOR_SECONDS - 1);
	expect(evaluate(now + 600)).toEqual([]);
	sample(
		{ state: 'starting', since_ms: since * 1000, reason: 'eBPF waiting' },
		since + CAPTURE_START_GRACE_FLOOR_SECONDS,
	);
	expect(evaluate(since + CAPTURE_START_GRACE_FLOOR_SECONDS)).toEqual([
		expect.objectContaining({ detail: expect.stringContaining('has not started: eBPF waiting') }),
	]);
});

test('clears on the first pass after capture becomes active', () => {
	sample({ state: 'unavailable', since_ms: now * 1000, reason: 'example' });
	expect(run(now).raised).toBe(1);
	sample({ state: 'active', since_ms: (now + 300) * 1000, verdict: 'ok' }, now + 300);
	expect(run(now + 301)).toEqual({ raised: 0, cleared: 1 });
	expect(listAlerts(db)).toHaveLength(0);
});

test('clears at once when probe contact goes stale or the probe enters diagnostic mode', () => {
	sample({ state: 'unavailable', since_ms: now * 1000, reason: 'example' });
	run(now);
	expect(run(now + 3_600)).toEqual({ raised: 0, cleared: 1 });

	sample({ state: 'unavailable', since_ms: now * 1000, reason: 'example' }, now + 3_600);
	expect(run(now + 3_600).raised).toBe(1);
	upsertConfig(db, { probe_compat_ok: '0' });
	expect(run(now + 3_601)).toEqual({ raised: 0, cleared: 1 });
	expect(evaluate(now + 3_601)).toEqual([]);
});

test('at a slow poll interval, starting may last about two polls before it counts', () => {
	const since = now - 5;
	sample({ state: 'starting', since_ms: since * 1000 });
	sample({ state: 'starting', since_ms: since * 1000 }, since + 2 * 300 + 59);
	expect(evaluate(since + 2 * 300 + 59)).toEqual([]);
	sample({ state: 'starting', since_ms: since * 1000 }, since + 2 * 300 + 60);
	expect(evaluate(since + 2 * 300 + 60)).toHaveLength(1);
});

test('stays down while a probe alert is still active, then appears once it clears', () => {
	sample({ state: 'unavailable', since_ms: now * 1000, reason: 'example' });
	raiseAlert(
		db,
		{ key: 'probe_unreachable:probe', rule: probeUnreachableRule.id, severity: 'critical', title: 'x' },
		now,
	);
	expect(evaluate()).toEqual([]);
	raiseAlert(db, { key: 'probe_incompatible:x', rule: 'probe_incompatible', severity: 'warn', title: 'x' }, now);
	db.run("UPDATE alerts SET cleared_at = ? WHERE rule = 'probe_unreachable'", [now]);
	expect(evaluate()).toEqual([]);
	db.run("UPDATE alerts SET cleared_at = ? WHERE rule = 'probe_incompatible'", [now]);
	expect(evaluate()).toHaveLength(1);
});
