import { describe, expect, test } from 'bun:test';
import { HDDDB } from '../data/generated/hdddb';
import { describeDrive, resolveTierEntry } from './index';

const tierOf = (model: string, state: string) => describeDrive(model).states.find(s => s.state === state);

describe('describeDrive', () => {
	test('a researched family reports its name, power management and state labels', () => {
		const p = describeDrive('ST16000NM001G-2KK103');
		expect(p.name).toBe('Seagate Exos X16');
		expect(p.researched).toBe(true);
		expect(p.generic).toBe(false);
		expect(p.power_mgmt).toBe('epc');
		expect(tierOf('ST16000NM001G-2KK103', 'IDLE_B')?.label).toBe('heads parked');
		expect(tierOf('ST16000NM001G-2KK103', 'IDLE_C')?.label).toBe('heads parked, reduced RPM');
	});

	test('the research notes stay out of the profile, and a tip is included', () => {
		const p = describeDrive('WDC WD80EFAX-68KNBN0');
		expect(p.tip).toBe('Spins at 7200 RPM, even if it reports 5400.');
		expect(describeDrive('ST16000NM001G-2KK103').tip).toBeNull();
		expect(JSON.stringify(p)).not.toContain('IDENTIFY DEVICE');
		expect(p.states.some(s => 'note' in s)).toBe(false);
	});

	test('a state missing from a researched map takes the ATA default, marked fallback (#396)', () => {
		const row = tierOf('HGST HDN726060ALE614', 'IDLE_A');
		expect(row?.source).toBe('fallback');
		expect(row?.tier).toBe('spinning');
		expect(tierOf('HGST HDN726060ALE614', 'IDLE')?.source).toBe('researched');
	});

	test('an upstream stub inherits the base map', () => {
		const p = describeDrive('GB1000EAFJL');
		expect(p.researched).toBe(false);
		expect(p.power_mgmt).toBe('unknown');
		expect(p.states.slice(1, 9).every(s => s.source === 'base')).toBe(true);
		expect(tierOf('GB1000EAFJL', 'IDLE_C')?.tier).toBe('low_power');
	});

	test('ACTIVE is spinning on every entry, and never an assumption', () => {
		for (const spec of HDDDB) {
			const { tier, source } = resolveTierEntry('ACTIVE or IDLE', spec);
			expect(tier).toBe('spinning');
			expect(source).toBe(spec.states?.ACTIVE ? 'researched' : 'standard');
		}
		expect(tierOf('HGST HUS726T4TALE6L4', 'ACTIVE')).toEqual({ state: 'ACTIVE', tier: 'spinning', source: 'standard' });
	});

	test('an unmatched or missing model is the generic entry', () => {
		expect(describeDrive('UNKNOWN-XYZ-9000').generic).toBe(true);
		expect(describeDrive(null).generic).toBe(true);
	});

	test('a matching variant is attached', () => {
		const v = describeDrive('HGST HDN726060ALE614').variant;
		expect(v?.rpm).toBe(7200);
		expect(v?.wattage?.IDLE).toBe(7.3);
		expect(v?.wattage?.STANDBY).toBeUndefined();
	});

	test('the states the probe reports about itself are listed with their tiers', () => {
		expect(tierOf('GB1000EAFJL', 'UNKNOWN')).toMatchObject({ tier: 'unreadable', source: 'unrecognised' });
		expect(tierOf('GB1000EAFJL', 'UNREADABLE')).toMatchObject({ tier: 'unreadable', source: 'probe' });
		expect(tierOf('SEAGATE ST4000NM0023', 'UNSUPPORTED')).toMatchObject({ tier: 'unsupported', source: 'probe' });
	});

	test('a model is described once', () => {
		expect(describeDrive('ST16000NM001G-2KK103')).toBe(describeDrive('ST16000NM001G-2KK103'));
	});
});
