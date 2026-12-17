import { describe, expect, test } from 'bun:test';
import { REMEDIES } from './registry';
import type { TimerResetEvidence } from './types';
import { buildSystemChanges, type ManagedFacts, NOT_CHECKED, type ViewInputs } from './view';

const flagged: TimerResetEvidence = {
	kind: 'timer_reset',
	diskId: 4,
	disk: 'backup-1',
	pool: 'backup',
	model: 'HGST HDN726060ALE614',
	outcome: 'raises',
	qualifyingSeconds: 7200,
	summary: 'Spinning with no platter I/O for 2h, beyond the expected standby window for its 30 min timer.',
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
		expect(r.diy.variants.map(v => v.host.pool)).toEqual(['fast']);
	});

	test('nothing flagged: not seen, but the steps are still there', () => {
		const r = spindown({ evidence: [tolerant] });
		expect(r.offered).toBe(false);
		expect(r.diy.variants.length).toBeGreaterThan(0);
		expect(r.evidence).toEqual([]);
		expect(r.not_offered).toContain('Not yet observed');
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
			const undo = r.diy.variants[0]!.undo;
			expect(undo.kind === 'steps' ? undo.steps.length : 0).toBeGreaterThan(0);
		});
	}
});

describe('version gating', () => {
	test('on a targeted release there is no note', () => {
		expect(spindown().version).toEqual({
			targets: ['25.10', '27.0'],
			verified_in: 'TS-25.10.7, TS-27.0.0',
			nas: '25.10.7',
			gate: 'targeted',
			note: null,
		});
	});

	test('on a later, unverified release it is offered, with a warning', () => {
		const r = spindown({ version: '28.0.0' });
		expect(r.version.gate).toBe('targeted');
		expect(r.version.note).toContain('this NAS runs 28.0.0');
		expect(r.managed.reason).not.toContain('Not offered');
	});

	test('on an earlier release the do-it-yourself path stays, with a warning', () => {
		const r = spindown({ version: '25.04.2.6' });
		expect(r.version.gate).toBe('untargeted');
		expect(r.version.note).toContain('this NAS runs 25.04.2.6');
		expect(r.diy).not.toBeNull();
		expect(r.managed).toMatchObject({
			available: false,
			reason: 'Not offered on TrueNAS 25.04.2.6: it targets 25.10 and later.',
		});
	});

	test('an unreadable release is unknown, not assumed', () => {
		const r = spindown({ version: null });
		expect(r.version.gate).toBe('unknown');
		expect(r.version.note).toContain('Could not read');
	});

	test('the managed path needs a targeted release, a TrueNAS connection and a write key', () => {
		const ready: ManagedFacts = {
			key: { configured: true, username: 'swremedy', updated_at: 1 },
			platformConfigured: true,
			platformAdmin: false,
			recorded: new Map(),
		};
		expect(spindown({ managed: ready }).managed).toMatchObject({ available: true, reason: '', can_undo: false });
		expect(spindown({ managed: ready, version: null }).managed.reason).toContain('could not read');
		expect(spindown({ managed: { ...ready, platformConfigured: false } }).managed.reason).toContain(
			'connected to TrueNAS',
		);
		for (const version of ['25.10.7', '27.0.0']) {
			expect(spindown({ version, managed: { ...ready, key: { configured: false } } }).managed.reason).toContain(
				'Full Admin',
			);
		}
		expect(spindown({ managed: { ...ready, key: { configured: false }, platformAdmin: true } }).managed).toMatchObject({
			available: true,
			platform_key_writes: true,
		});
		expect(spindown().managed.available).toBe(false);
	});

	test('undo stays possible on an untargeted release, but never without a key', () => {
		const recorded = new Map([['truenas-spindown' as const, { init_ids: [1], cron_ids: [3, 4], applied_at: 5 }]]);
		const facts: ManagedFacts = {
			key: { configured: true, username: 'swremedy', updated_at: 1 },
			platformConfigured: true,
			platformAdmin: false,
			recorded,
		};
		const moved = spindown({ managed: facts, version: '25.04.2.6' }).managed;
		expect([moved.available, moved.can_undo]).toEqual([false, true]);
		expect(spindown({ managed: { ...facts, key: { configured: false } } }).managed.can_undo).toBe(false);
		expect(spindown({ managed: { ...facts, key: { configured: false }, platformAdmin: true } }).managed.can_undo).toBe(
			true,
		);
	});
});
