import { describe, test, expect } from 'bun:test';
import { openMemoryDb } from '../../../db';
import type { AlertContext } from '../types';
import { probeIncompatibleRule } from './probeIncompatible';
import { probeContactIsFresh, probeIsRecording, probeUnreachableRule } from './probeUnreachable';
import { driveVanishedRule } from './driveVanished';

const NOW = 1_700_000_000;
const FRESH = String(NOW - 10);
const STALE = String(NOW - 600);

function ctx(config: Record<string, string>): AlertContext {
	return { db: openMemoryDb(), config, now: NOW };
}

const zfsTooOld = {
	name: 'zfs',
	required: '>=2.3.0',
	found: '2.2.2',
	status: 'fail' as const,
	detail: 'the host has zfs 2.2.2 but the probe needs >= 2.3.0',
};

const journalctlMissing = {
	name: 'journalctl',
	required: 'present',
	found: '',
	status: 'warn' as const,
	detail: 'the host does not provide journalctl',
};

const zfsOk = { name: 'zfs', required: '>=2.3.0', found: '2.3.2', status: 'ok' as const, detail: '' };

describe('probeIncompatibleRule', () => {
	test('silent when the probe has never reported a verdict', () => {
		expect(probeIncompatibleRule.evaluate(ctx({ probe_last_contact: FRESH }))).toEqual([]);
	});

	test('silent when every check passes', () => {
		const drafts = probeIncompatibleRule.evaluate(
			ctx({
				probe_last_contact: FRESH,
				probe_compat_ok: '1',
				probe_compat_checks: JSON.stringify([zfsOk]),
			}),
		);
		expect(drafts).toEqual([]);
	});

	test('raises critical on a core failure, naming required and found', () => {
		const drafts = probeIncompatibleRule.evaluate(
			ctx({
				probe_last_contact: FRESH,
				probe_compat_ok: '0',
				probe_compat_checks: JSON.stringify([zfsTooOld, journalctlMissing]),
			}),
		);
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe('probe');
		expect(drafts[0]!.severity).toBe('critical');
		// The diagnosis is the versions, so they belong in the text.
		expect(drafts[0]!.detail).toContain('needs >=2.3.0');
		expect(drafts[0]!.detail).toContain('found 2.2.2');
		expect(drafts[0]!.context).toMatchObject({ failed: ['zfs'] });
	});

	test('raises warning when checks only degrade features', () => {
		const drafts = probeIncompatibleRule.evaluate(
			ctx({
				probe_last_contact: FRESH,
				probe_compat_ok: '1',
				probe_compat_checks: JSON.stringify([zfsOk, journalctlMissing]),
			}),
		);
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.severity).toBe('warn');
		expect(drafts[0]!.detail).toContain('journalctl');
		expect(drafts[0]!.context).toMatchObject({ warned: ['journalctl'] });
	});

	test('a check with no found value reads as "not found"', () => {
		const drafts = probeIncompatibleRule.evaluate(
			ctx({
				probe_last_contact: FRESH,
				probe_compat_ok: '0',
				probe_compat_checks: JSON.stringify([{ ...journalctlMissing, status: 'fail' }]),
			}),
		);
		expect(drafts[0]!.detail).toContain('not found');
	});

	// The suppression relationship: a probe we cannot reach tells us nothing
	// about its host, and the stored verdict is a stale snapshot. Only
	// probe_unreachable should speak.
	test('silent when the probe is genuinely unreachable', () => {
		const config = {
			probe_last_contact: STALE,
			probe_compat_ok: '0',
			probe_compat_checks: JSON.stringify([zfsTooOld]),
		};
		expect(probeIncompatibleRule.evaluate(ctx(config))).toEqual([]);
		// …and the rule that *should* fire, does.
		expect(probeUnreachableRule.evaluate(ctx(config))).toHaveLength(1);
	});

	// Diagnostic mode is the inverse case and the one that matters most: the
	// probe answers /health every tick, so contact is fresh and this rule is the
	// only one that fires.
	test('diagnostic mode raises this rule and not probe_unreachable', () => {
		const config = {
			probe_last_contact: FRESH,
			probe_compat_ok: '0',
			probe_compat_checks: JSON.stringify([zfsTooOld]),
		};
		expect(probeIncompatibleRule.evaluate(ctx(config))).toHaveLength(1);
		expect(probeUnreachableRule.evaluate(ctx(config))).toEqual([]);
	});

	test('a bad verdict with no detail still raises', () => {
		const drafts = probeIncompatibleRule.evaluate(ctx({ probe_last_contact: FRESH, probe_compat_ok: '0' }));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.severity).toBe('critical');
	});

	test('corrupt check JSON degrades to the verdict rather than throwing', () => {
		const drafts = probeIncompatibleRule.evaluate(
			ctx({ probe_last_contact: FRESH, probe_compat_ok: '0', probe_compat_checks: 'not json{' }),
		);
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.context).toMatchObject({ failed: [] });
	});
});

// Diagnostic mode ages every recorded timestamp exactly like an outage does —
// the probe answers /health but records nothing. Rules that read that data must
// stay silent, or a host-compat problem is reported as vanished hardware.
describe('diagnostic mode suppresses data-derived rules', () => {
	const diagnosticMode = {
		probe_last_contact: FRESH, // the probe IS answering
		probe_compat_ok: '0', // …but cannot do its job
		probe_compat_checks: JSON.stringify([zfsTooOld]),
	};

	test('probeIsRecording is false while contact is fresh but compat failed', () => {
		expect(probeContactIsFresh(ctx(diagnosticMode))).toBe(true);
		expect(probeIsRecording(ctx(diagnosticMode))).toBe(false);
	});

	test('a healthy probe is both reachable and recording', () => {
		const healthy = { probe_last_contact: FRESH, probe_compat_ok: '1' };
		expect(probeContactIsFresh(ctx(healthy))).toBe(true);
		expect(probeIsRecording(ctx(healthy))).toBe(true);
	});

	// A probe predating #33 reports no verdict. Absence must not silence
	// everything — that would disable the alerting system on older probes.
	test('no verdict still counts as recording', () => {
		expect(probeIsRecording(ctx({ probe_last_contact: FRESH }))).toBe(true);
	});

	test('a warn-only verdict still counts as recording', () => {
		const degraded = { probe_last_contact: FRESH, probe_compat_ok: '1' };
		expect(probeIsRecording(ctx(degraded))).toBe(true);
	});

	// The headline case: drive_vanished must not claim the disks are gone.
	test('drive_vanished stays silent in diagnostic mode', () => {
		const db = openMemoryDb();
		const stale = NOW - 100_000;
		db.prepare(`INSERT INTO disks (id, serial, model, last_seen_at) VALUES (1, 'SN1', 'M', ?)`).run(stale);
		db.prepare(
			`INSERT INTO pool_memberships (disk_id, pool, device, joined_at, left_at) VALUES (1, 'tank', '/dev/sda', 0, NULL)`,
		).run();

		const diagnostic: AlertContext = { db, config: diagnosticMode, now: NOW };
		expect(driveVanishedRule.evaluate(diagnostic)).toEqual([]);

		// Same stale data, but a probe that is genuinely recording: now the disk
		// really is missing, and the rule must still fire. Without this the test
		// would pass even if the rule were broken outright.
		const recording: AlertContext = {
			db,
			config: { probe_last_contact: FRESH, probe_compat_ok: '1' },
			now: NOW,
		};
		expect(driveVanishedRule.evaluate(recording)).toHaveLength(1);
	});
});
