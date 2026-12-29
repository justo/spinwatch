import { describe, expect, test } from 'bun:test';
import { matchSpec, resolveTier, resolveVariant } from './index';
import { defaultPowerTier, type RawPowerState } from '@spinwatch/shared';
import { HDDDB } from '../data/generated/hdddb';

// Model strings below are realistic (family + firmware suffix) because upstream
// drivedb.h regexes typically anchor on the trailing "-.*" firmware segment.

describe('matchSpec', () => {
	test('matches a Seagate Exos family by model string', () => {
		expect(matchSpec('ST16000NM001G-2KK103').name).toBe('Seagate Exos X16');
		expect(matchSpec('ST12000NM001G-2MV103').name).toContain('Exos');
	});

	test('matches Seagate IronWolf and IronWolf Pro', () => {
		expect(matchSpec('ST8000VN004-2M2101').name).toBe('Seagate IronWolf');
		expect(matchSpec('ST18000NT001-3NF101').name).toBe('Seagate IronWolf Pro');
	});

	test('matches HGST Deskstar NAS by model string', () => {
		expect(matchSpec('HGST HDN726060ALE614').name).toBe('HGST Deskstar NAS');
		expect(matchSpec('HGST HDN724040ALE640').name).toBe('HGST Deskstar NAS');
	});

	test('matches WD Red Pro by model string', () => {
		expect(matchSpec('WDC WD4003FFBX-68MU3N0').name).toBe('Western Digital Red Pro');
	});

	test('matches WD Gold by model string', () => {
		expect(matchSpec('WDC WD121KRYZ-01W0RB0').name).toBe('Western Digital Gold');
	});

	test('returns generic for unrecognised model', () => {
		expect(matchSpec('UNKNOWN-XYZ-9000').match).toBe('.*');
	});

	test('returns generic for null or undefined', () => {
		expect(matchSpec(null).match).toBe('.*');
		expect(matchSpec(undefined).match).toBe('.*');
	});
});

describe('curated overlay applied to upstream families', () => {
	test('Seagate Exos family carries EPC power data', () => {
		const spec = matchSpec('ST16000NM001G-2KK103');
		expect(spec.power_mgmt).toBe('epc');
		expect(spec.states?.['IDLE_C']?.tier).toBe('low_power');
	});

	test('WD Gold does not inherit enterprise APM/EPC claims without model evidence', () => {
		expect(matchSpec('WDC WD121KRYZ-01W0RB0').power_mgmt).toBe('unknown');
	});
});

describe('resolveTier — Seagate Exos (EPC)', () => {
	const spec = matchSpec('ST16000NM001G-2KK103');

	test('ACTIVE and ACTIVE or IDLE → spinning', () => {
		expect(resolveTier('ACTIVE', spec)).toBe('spinning');
		expect(resolveTier('ACTIVE or IDLE', spec)).toBe('spinning');
	});

	test('IDLE_A and IDLE_B → spinning', () => {
		expect(resolveTier('IDLE_A', spec)).toBe('spinning');
		expect(resolveTier('IDLE_B', spec)).toBe('spinning');
	});

	test('IDLE_C and STANDBY_Y → low_power', () => {
		expect(resolveTier('IDLE_C', spec)).toBe('low_power');
		expect(resolveTier('STANDBY_Y', spec)).toBe('low_power');
	});

	test('STANDBY, STANDBY_Z, SLEEP → sleep', () => {
		expect(resolveTier('STANDBY', spec)).toBe('sleep');
		expect(resolveTier('STANDBY_Z', spec)).toBe('sleep');
		expect(resolveTier('SLEEP', spec)).toBe('sleep');
	});
});

describe('resolveTier — HGST Deskstar NAS (APM)', () => {
	const spec = matchSpec('HGST HDN726060ALE614');

	test('ACTIVE and ACTIVE or IDLE → spinning', () => {
		expect(resolveTier('ACTIVE', spec)).toBe('spinning');
		expect(resolveTier('ACTIVE or IDLE', spec)).toBe('spinning');
	});

	test('plain IDLE → spinning; APM capability alone does not prove a deeper state', () => {
		expect(resolveTier('IDLE', spec)).toBe('spinning');
	});

	test('STANDBY → sleep', () => {
		expect(resolveTier('STANDBY', spec)).toBe('sleep');
	});

	test('a state this drive map omits takes the ATA default, never sleep (#396)', () => {
		expect(resolveTier('IDLE_A', spec)).toBe('spinning');
		expect(resolveTier('IDLE_C', spec)).toBe('low_power');
		expect(resolveTier('STANDBY_Z', spec)).toBe('sleep');
	});
});

describe('resolveTier — fallback', () => {
	test('a state naming no power level → unreadable, not sleep', () => {
		const spec = matchSpec('ST16000NM001G-2KK103');
		expect(resolveTier('UNKNOWN', spec)).toBe('unreadable');
		expect(resolveTier('UNKNOWN_STATE', spec)).toBe('unreadable');
	});
});

describe('resolveTier — stub entry (no states) inherits base', () => {
	// An un-researched stub carries only name + match. It must not report every
	// state as 'sleep'; it inherits the base default map.
	const stub = { name: 'Some Upstream Family', match: '^STUB' };

	test('ACTIVE → spinning via base map, not sleep', () => {
		expect(resolveTier('ACTIVE', stub)).toBe('spinning');
	});

	test('IDLE_C → low_power via base map', () => {
		expect(resolveTier('IDLE_C', stub)).toBe('low_power');
	});

	test('STANDBY → sleep', () => {
		expect(resolveTier('STANDBY', stub)).toBe('sleep');
	});

	test('a state naming no power level → unreadable', () => {
		expect(resolveTier('NONSENSE', stub)).toBe('unreadable');
	});
});

describe('generic catch-all is a stateless stub that inherits base', () => {
	const spec = matchSpec('TOTALLY-UNKNOWN-DRIVE');

	test('matches the generic .* entry', () => {
		expect(spec.match).toBe('.*');
		expect(spec.name).toBe('Generic / Unknown Drive');
	});

	test('defines no states of its own', () => {
		expect(spec.states).toBeUndefined();
	});

	test('still resolves tiers through base', () => {
		expect(resolveTier('ACTIVE', spec)).toBe('spinning');
		expect(resolveTier('IDLE_C', spec)).toBe('low_power');
		expect(resolveTier('STANDBY', spec)).toBe('sleep');
	});
});

describe('a bare upstream stub (no matching overlay) resolves like generic', () => {
	test('an undocumented model still resolves ACTIVE → spinning', () => {
		const spec = matchSpec('TOSHIBA MG06ACA10TAY');
		expect(spec.states).toBeUndefined();
		expect(resolveTier('ACTIVE', spec)).toBe('spinning');
		expect(resolveTier('STANDBY', spec)).toBe('sleep');
	});
});

describe('resolveVariant', () => {
	test('returns null for a spec with no variants', () => {
		const spec = matchSpec('TOSHIBA MG06ACA10TAY');
		expect(resolveVariant('TOSHIBA MG06ACA10TAY', spec)).toBeNull();
	});

	test('returns null for null or undefined model', () => {
		const spec = matchSpec('HGST HDN724040ALE640');
		expect(resolveVariant(null, spec)).toBeNull();
		expect(resolveVariant(undefined, spec)).toBeNull();
	});

	test('returns matching variant for HGST HDN724040ALE640', () => {
		const spec = matchSpec('HGST HDN724040ALE640');
		const variant = resolveVariant('HGST HDN724040ALE640', spec);
		expect(variant).not.toBeNull();
		expect(variant?.rpm).toBe(7200);
		expect(variant?.source).toBe('review');
		expect(variant?.wattage?.['ACTIVE']).toBe(8.8);
		expect(variant?.wattage?.['IDLE']).toBe(6.9);
		expect(variant?.wattage?.['STANDBY']).toBeUndefined();
	});

	test('returns different variant for HGST HDN726060ALE614', () => {
		const spec = matchSpec('HGST HDN726060ALE614');
		const variant = resolveVariant('HGST HDN726060ALE614', spec);
		expect(variant).not.toBeNull();
		expect(variant?.wattage?.['IDLE']).toBe(7.3);
	});
});

describe('state notes', () => {
	test('IDLE_A on a Seagate Exos has a note', () => {
		const spec = matchSpec('ST16000NM001G-2KK103');
		expect(spec.states?.['IDLE_A']?.note).toContain('Load_Cycle_Count');
	});

	test('ACTIVE on a Seagate Exos has no note', () => {
		const spec = matchSpec('ST16000NM001G-2KK103');
		expect(spec.states?.['ACTIVE']?.note).toBeUndefined();
	});

	test('IDLE on hgst-deskstar-nas has a note about APM', () => {
		const spec = matchSpec('HGST HDN726060ALE614');
		expect(spec.states?.['IDLE']?.note).toContain('APM');
	});
});

describe('drive-level notes', () => {
	test('Seagate Exos has drive-level notes mentioning EPC', () => {
		const spec = matchSpec('ST16000NM001G-2KK103');
		expect(spec.notes).toContain('EPC');
	});

	test('WD Red Pro explains unspecified advanced capabilities', () => {
		const spec = matchSpec('WDC WD4003FFBX-68MU3N0');
		expect(spec.notes).toContain('does not establish APM/EPC');
	});

	test('generic has drive-level notes', () => {
		const spec = matchSpec('TOTALLY-UNKNOWN-DRIVE');
		expect(spec.notes).toContain('Fallback');
	});
});

describe('resolveTier — no reading', () => {
	const spec = matchSpec('WDC WD40EFRX-68N32N0');
	test('UNREADABLE is its own tier, never sleep', () => {
		expect(resolveTier('UNREADABLE', spec)).toBe('unreadable');
	});
	test('UNSUPPORTED (a non-ATA drive, #356) is its own tier, never sleep', () => {
		expect(resolveTier('UNSUPPORTED', spec)).toBe('unsupported');
		expect(resolveTier('UNSUPPORTED', matchSpec('SEAGATE ST4000NM0023'))).toBe('unsupported');
	});
});

describe('every researched overlay, every raw state (#396)', () => {
	const overlays = HDDDB.filter(spec => spec.states !== undefined);
	const spinning: RawPowerState[] = ['ACTIVE', 'IDLE', 'IDLE_A', 'IDLE_B'];

	test('there are overlays to check', () => {
		expect(overlays.length).toBeGreaterThan(0);
	});

	for (const spec of overlays) {
		test(`${spec.name}: no full-RPM state resolves to sleep`, () => {
			for (const state of spinning) expect(resolveTier(state, spec)).toBe('spinning');
			expect(resolveTier('IDLE_C', spec)).not.toBe('sleep');
		});

		test(`${spec.name}: no-reading states keep their own tiers`, () => {
			expect(resolveTier('UNKNOWN', spec)).toBe('unreadable');
			expect(resolveTier('UNREADABLE', spec)).toBe('unreadable');
			expect(resolveTier('UNSUPPORTED', spec)).toBe('unsupported');
		});
	}
});

describe('unknown states cannot be assigned power levels by a curated entry', () => {
	test('unknown and invalid keys are refused ahead of model data', () => {
		const spec = {
			name: 'Example drive',
			match: '.*',
			states: { UNKNOWN: { tier: 'sleep' as const }, 'UNKNOWN 0x7f': { tier: 'sleep' as const } },
		};
		expect(resolveTier('UNKNOWN', spec)).toBe('unreadable');
		expect(resolveTier('UNKNOWN 0x7f', spec)).toBe('unreadable');
		expect(resolveTier('constructor', spec)).toBe('unreadable');
	});
});

test('the STANDBY_Y default matches every entry that defines it', () => {
	const tiers = HDDDB.flatMap(spec => spec.states?.STANDBY_Y?.tier ?? []);
	expect(tiers.length).toBeGreaterThan(0);
	expect(new Set(tiers)).toEqual(new Set([defaultPowerTier('STANDBY_Y')!]));
	expect(resolveTier('STANDBY_Y', matchSpec('NO SUCH MODEL'))).toBe('low_power');
});

describe('timeline and hdddb sleep verdicts agree', () => {
	test('every default and curated state uses the resolved tier', async () => {
		const { DEFAULT_POWER_TIERS, POWER_STATE_BY_KEY, rawToTimelineState } = await import('@spinwatch/shared');
		const { HDDDB } = await import('../data/generated/hdddb');
		for (const spec of HDDDB) {
			for (const state of [
				...Object.keys(DEFAULT_POWER_TIERS),
				'UNKNOWN',
				'UNREADABLE',
				'UNSUPPORTED',
				'UNKNOWN 0x7f',
			]) {
				const tier = resolveTier(state, spec);
				expect(!!POWER_STATE_BY_KEY[rawToTimelineState(state, tier)]?.asleep).toBe(tier === 'sleep');
			}
		}
	});
	test('model overrides control sleep, including both directions of disagreement', async () => {
		const { POWER_STATE_BY_KEY, rawToTimelineState } = await import('@spinwatch/shared');
		for (const tier of ['sleep', 'spinning', 'low_power'] as const) {
			const spec = { name: 'Example model', match: 'EXAMPLE', states: { IDLE_C: { tier }, STANDBY_Y: { tier } } };
			for (const raw of ['IDLE_C', 'STANDBY_Y']) {
				expect(!!POWER_STATE_BY_KEY[rawToTimelineState(raw, resolveTier(raw, spec))]?.asleep).toBe(tier === 'sleep');
			}
		}
	});
});
