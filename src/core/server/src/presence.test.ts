import { describe, test, expect } from 'bun:test';
import { absenceCutoff, diskAbsenceCutoff, isPresent, MISSED_INTERVALS, MIN_GRACE_SECONDS } from './presence';

const NOW = 1_800_000_000;

describe('absenceCutoff', () => {
	test('allows several missed polls before calling a drive absent', () => {
		expect(absenceCutoff(60, NOW)).toBe(NOW - MISSED_INTERVALS * 60);
	});

	test('floors the grace so a fast poll interval cannot make it hair-trigger', () => {
		// 5 × 10s is 50s: three ticks of jitter would read as a pulled drive.
		expect(absenceCutoff(10, NOW)).toBe(NOW - MIN_GRACE_SECONDS);
	});
});

describe('isPresent', () => {
	const cutoff = absenceCutoff(30, NOW);

	test('a stamp at the cutoff still counts as present', () => {
		expect(isPresent(cutoff, cutoff)).toBe(true);
	});

	test('a stamp older than the cutoff is absent', () => {
		expect(isPresent(cutoff - 1, cutoff)).toBe(false);
	});

	test('never observed is not present', () => {
		// A disk row with no sighting behind it has the same standing as one whose
		// sightings stopped — neither is evidence the drive is there.
		expect(isPresent(null, cutoff)).toBe(false);
		expect(isPresent(undefined, cutoff)).toBe(false);
	});
});

// While the probe is down every stamp ages at once, so absence says nothing
// about any one drive. Without this the whole fleet reads as pulled hardware
// during a three-minute outage — a worse lie than the stale state it replaced.
describe('diskAbsenceCutoff', () => {
	const recording = { probe_last_contact: String(NOW), poll_interval_seconds: '30' };

	test('judges disks while the probe is recording', () => {
		expect(diskAbsenceCutoff(recording, NOW)).toBe(absenceCutoff(30, NOW));
	});

	test('judges nothing while probe contact is stale', () => {
		expect(diskAbsenceCutoff({ ...recording, probe_last_contact: String(NOW - 3600) }, NOW)).toBeNull();
	});

	test('judges nothing while the probe fails its host checks', () => {
		// Diagnostic mode (#33): /info answers, /drives 503s, nothing is recorded.
		expect(diskAbsenceCutoff({ ...recording, probe_compat_ok: '0' }, NOW)).toBeNull();
	});

	test('judges nothing while the probe has not read pool membership yet', () => {
		// #231: /info answers and the verdict passes, but /drives 503s until
		// middlewared first answers disk.query — stamps age with nothing behind them.
		expect(diskAbsenceCutoff({ ...recording, probe_compat_ok: '1', probe_discovery_pending: '1' }, NOW)).toBeNull();
	});

	test('judges nothing when the probe has never been in contact', () => {
		expect(diskAbsenceCutoff({}, NOW)).toBeNull();
	});

	test('a null cutoff reports every disk present, however old the stamp', () => {
		expect(isPresent(0, null)).toBe(true);
		expect(isPresent(null, null)).toBe(true);
	});
});
