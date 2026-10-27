import { describe, test, expect } from 'bun:test';
import { causeGuidanceId, causeGuidanceIds, causesWithGuidance } from './guidance';
import { zfsAttributionLabel } from './zfs';
import { guidanceById, guidanceOnly } from '../knowledge/registry';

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

	test('is keyed on source as well as name', () => {
		expect(causeGuidanceId('journal', 'ZFS scrub')).toBeNull();
		expect(causeGuidanceId('zfs', 'ZFS snapshot')).toBeNull();
	});

	test('every guidance-only entry is reachable from some cause', () => {
		expect([...causeGuidanceIds].sort()).toEqual(guidanceOnly.map(g => g.id).sort());
	});

	test('the reverse lookup names the keys wake attributions carry', () => {
		expect(causesWithGuidance('zfs-scrub')).toEqual([{ source: 'zfs', name: 'ZFS scrub' }]);
		expect(causesWithGuidance('samba-smbd')).toEqual([]);
	});
});
