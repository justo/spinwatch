import { describe, expect, test } from 'bun:test';
import { describeDrive, matchSpec, resolveTier } from './index';

const tierOf = (model: string, state: string) => describeDrive(model).states.find(s => s.state === state);

describe('describeDrive', () => {
	test('a researched family reports its name, power management and notes', () => {
		const p = describeDrive('ST16000NM001G-2KK103');
		expect(p.name).toBe('Seagate Exos X16');
		expect(p.researched).toBe(true);
		expect(p.generic).toBe(false);
		expect(p.power_mgmt).toBe('epc');
		expect(p.notes).toContain('EPC only');
		expect(tierOf('ST16000NM001G-2KK103', 'IDLE_A')?.note).toContain('Load_Cycle_Count');
	});

	test('a state missing from a researched map is marked fallback (#396)', () => {
		const row = tierOf('HGST HDN726060ALE614', 'IDLE_A');
		expect(row?.source).toBe('fallback');
		expect(row?.tier).toBe('sleep');
		expect(tierOf('HGST HDN726060ALE614', 'IDLE')?.source).toBe('researched');
	});

	test('an upstream stub inherits the base map', () => {
		const p = describeDrive('GB1000EAFJL');
		expect(p.researched).toBe(false);
		expect(p.power_mgmt).toBe('unknown');
		expect(p.states.every(s => s.source === 'base')).toBe(true);
		expect(tierOf('GB1000EAFJL', 'IDLE_C')?.tier).toBe('low_power');
	});

	test('an unmatched or missing model is the generic entry', () => {
		expect(describeDrive('UNKNOWN-XYZ-9000').generic).toBe(true);
		expect(describeDrive(null).generic).toBe(true);
	});

	test('a matching variant is attached', () => {
		const v = describeDrive('HGST HDN726060ALE614').variant;
		expect(v?.rpm).toBe(7200);
		expect(v?.wattage?.STANDBY).toBe(0.8);
	});

	test('every tier agrees with resolveTier', () => {
		for (const model of ['ST16000NM001G-2KK103', 'HGST HDN724040ALE614', 'GB1000EAFJL', 'nothing']) {
			const spec = matchSpec(model);
			for (const s of describeDrive(model).states) expect(s.tier).toBe(resolveTier(s.state, spec));
		}
	});
});
