import { describe, test, expect } from 'bun:test';
import { causeGuidanceId, causeGuidanceIds, causesWithGuidance } from './guidance';
import { zfsAttributionLabel } from './zfs';
import { SNAPSHOT_OP_LABEL } from './snapshot';
import { SMART_TEST_PROCESS } from './journal';
import { guidanceById, guidanceOnly, programs } from '../knowledge/registry';

// Every kind the probe reports (src/probe/internal/zfs/activity.go).
const PROBE_ZFS_KINDS = ['scrub', 'resilver', 'rebuild', 'trim', 'initialize', 'expand'];

describe('causeGuidanceId', () => {
	test('every ZFS maintenance kind carries guidance that exists', () => {
		for (const kind of PROBE_ZFS_KINDS) {
			const id = causeGuidanceId('zfs', zfsAttributionLabel(kind));
			expect(id).not.toBeNull();
			expect(guidanceById(id!)).toBeDefined();
		}
	});

	test('a txg sync carries guidance', () => {
		expect(guidanceById(causeGuidanceId('txg', 'ZFS txg sync')!)?.label).toBe('ZFS txg sync');
	});

	test('every snapshot operation the probe reports carries guidance (#338)', () => {
		for (const label of Object.values(SNAPSHOT_OP_LABEL)) {
			expect(guidanceById(causeGuidanceId('zfs', label)!)?.label).toBe(label);
		}
	});

	test('a SMART test carries guidance', () => {
		expect(causeGuidanceId('journal', SMART_TEST_PROCESS)).toBe('smart-test');
	});

	test('a journal daemon the KB recognised carries its program’s guidance (#180)', () => {
		expect(causeGuidanceId('journal', 'middlewared')).toBe('truenas-middlewared');
		expect(causeGuidanceId('journal', 'smbd')).toBe('samba-smbd');
		expect(causeGuidanceId('journal', 'asyncio_loop')).toBeNull();
	});

	test('display names are unique, so a journal name finds one program', () => {
		const names = programs.flatMap(p => (p.displayName ? [p.displayName] : []));
		expect(new Set(names).size).toBe(names.length);
	});

	test('is keyed on source as well as name', () => {
		expect(causeGuidanceId('journal', 'ZFS scrub')).toBeNull();
		expect(causeGuidanceId('zfs', SMART_TEST_PROCESS)).toBeNull();
		expect(causeGuidanceId('txg', 'middlewared')).toBeNull();
	});

	test('every guidance-only entry is reachable from some cause', () => {
		expect(causeGuidanceIds).toEqual(expect.arrayContaining(guidanceOnly.map(g => g.id)));
	});

	test('the reverse lookup names the keys wake attributions carry', () => {
		expect(causesWithGuidance('zfs-scrub')).toEqual([{ source: 'zfs', name: 'ZFS scrub' }]);
		expect(causesWithGuidance('samba-smbd')).toEqual([{ source: 'journal', name: 'smbd' }]);
	});
});
