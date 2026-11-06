import { describe, expect, test } from 'bun:test';
import { REMEDIES } from './registry';
import type { TimerResetEvidence } from './types';
import { buildSystemChanges, MANAGED_PATH_BUILT, NOT_CHECKED, type ViewInputs } from './view';

const flagged: TimerResetEvidence = {
	kind: 'timer_reset',
	diskId: 4,
	disk: 'backup-1',
	pool: 'backup',
	model: 'HGST HDN726060ALE614',
	outcome: 'raises',
	qualifyingSeconds: 7200,
	driveTimerSeconds: null,
	summary: 'Spinning with no platter I/O for 2h, past its 30 min standby timer.',
};
const tolerant: TimerResetEvidence = { ...flagged, diskId: 1, disk: 'tank-1', outcome: 'slept', summary: '' };

const inputs = (o: Partial<ViewInputs> = {}): ViewInputs => ({
	enabled: true,
	evidence: [flagged, tolerant],
	context: { hostPools: [{ pool: 'fast', kind: 'ssd' }] },
	version: '25.10.7',
	...o,
});

const spindown = (o: Partial<ViewInputs> = {}) => buildSystemChanges(inputs(o)).remedies[0]!;

describe('buildSystemChanges', () => {
	test('the kill switch hides everything, plans included', () => {
		expect(buildSystemChanges(inputs({ enabled: false }))).toEqual({ enabled: false, remedies: [] });
	});

	test('lists every registered remedy when on', () => {
		const body = buildSystemChanges(inputs());
		expect(body.enabled).toBe(true);
		expect(body.remedies.map(r => r.id)).toEqual(REMEDIES.map(r => r.id));
	});

	test('an offered remedy cites only the drives that justify it, and carries its plan', () => {
		const r = spindown();
		expect(r.offered).toBe(true);
		expect(r.not_offered).toBeNull();
		expect(r.evidence).toEqual([
			{
				kind: 'timer_reset',
				cause: null,
				disk_id: 4,
				disk: 'backup-1',
				pool: 'backup',
				model: 'HGST HDN726060ALE614',
				summary: flagged.summary,
			},
		]);
		expect(r.diy?.variants.map(v => v.host.pool)).toEqual(['fast']);
	});

	test('nothing flagged: no offer, no script, and a reason', () => {
		const r = spindown({ evidence: [tolerant] });
		expect(r.offered).toBe(false);
		expect(r.diy).toBeNull();
		expect(r.evidence).toEqual([]);
		expect(r.not_offered).toContain('No drive');
	});

	test('no evidence at all is no offer either', () => {
		expect(spindown({ evidence: [] }).offered).toBe(false);
	});

	test('never checked reads unknown, saying so', () => {
		expect(spindown().status).toEqual(NOT_CHECKED);
	});

	test('serves the recorded status', () => {
		const recorded = {
			state: 'lapsed' as const,
			summary: 'It was in effect.',
			facts: [{ label: 'a', value: 'b' }],
			in_effect: null,
			confirmed: false,
		};
		expect(spindown({ statuses: new Map([['truenas-spindown', recorded]]) }).status).toEqual(recorded);
	});

	for (const state of ['applied_by_hand', 'applied_by_spinwatch', 'partial', 'lapsed', 'drifted'] as const) {
		test(`${state} keeps the steps and undo once the evidence is gone`, () => {
			const r = spindown({
				evidence: [tolerant],
				statuses: new Map([
					['truenas-spindown', { state, summary: 's', facts: [], in_effect: null, confirmed: false }],
				]),
			});
			expect(r.offered).toBe(false);
			expect(r.diy).not.toBeNull();
		});
	}

	for (const state of ['not_applied', 'unknown'] as const) {
		test(`${state} with no evidence renders no script`, () => {
			const r = spindown({
				evidence: [tolerant],
				statuses: new Map([
					['truenas-spindown', { state, summary: 's', facts: [], in_effect: null, confirmed: false }],
				]),
			});
			expect(r.diy).toBeNull();
		});
	}
});

describe('version gating', () => {
	test('on a targeted release there is no note', () => {
		expect(spindown().version).toEqual({
			targets: ['25.10'],
			verified_in: 'TS-25.10.7',
			nas: '25.10.7',
			gate: 'targeted',
			note: null,
		});
	});

	test('on another release the do-it-yourself path stays, with a warning', () => {
		const r = spindown({ version: '26.0.0' });
		expect(r.version.gate).toBe('untargeted');
		expect(r.version.note).toContain('this NAS runs 26.0.0');
		expect(r.diy).not.toBeNull();
		expect(r.managed).toEqual({ available: false, reason: expect.stringContaining('Not offered on TrueNAS 26.0.0') });
	});

	test('an unreadable release is unknown, not assumed', () => {
		const r = spindown({ version: null });
		expect(r.version.gate).toBe('unknown');
		expect(r.version.note).toContain('could not read');
	});

	test('the managed path is disabled everywhere until #430', () => {
		expect(MANAGED_PATH_BUILT).toBe(false);
		for (const version of ['25.10.7', '26.0.0', null]) {
			expect(spindown({ version }).managed.available).toBe(false);
		}
		expect(spindown().managed.reason).toContain('#430');
	});
});
