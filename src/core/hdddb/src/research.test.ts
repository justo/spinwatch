import { describe, expect, test } from 'bun:test';
import { describeDrive, matchSpec, resolveTierEntry, resolveVariant } from './index';

const variant = (model: string) => resolveVariant(model, matchSpec(model));

describe('researched model boundaries', () => {
	test.each([
		['WDC WD120EFGX-example', 'Western Digital Red Plus'],
		['WDC WD40EFRX-example', 'Western Digital Red Plus'],
		['WDC WD40EFAX-example', 'Western Digital Red (SMR)'],
		['WDC WD4003FFBX-example', 'Western Digital Red Pro'],
		['WDC WD64PURZ-example', 'Western Digital Purple (Pro)'],
		['ST16000NM001G-example', 'Seagate Exos X16'],
		['ST18000NM000J-example', 'Seagate Exos X18'],
		['ST20000NM007D-example', 'Seagate Exos X20/X22'],
		['ST22000NM001E-example', 'Seagate Exos X20/X22'],
		['ST10000VE0008-example', 'Seagate SkyHawk AI'],
		['WDC  WUS721010ALE6L4', 'Western Digital Ultrastar DC HC330'],
		['WDC WUH721414ALE6L4', 'Western Digital Ultrastar DC HC530'],
		['ST8000NM000A-example', 'Seagate Exos 7E8'],
		['HGST HUS728T8TALE6L4', 'HGST Ultrastar HC310/320'],
		['ST18000NT001-example', 'Seagate IronWolf Pro'],
		['ST20000NE000-example', 'Seagate IronWolf Pro'],
		['ST8000NE001-example', 'Seagate IronWolf Pro'],
		['ST4000VN008-example', 'Seagate IronWolf'],
		['ST8000VN004-example', 'Seagate IronWolf'],
		['ST2000VX015-example', 'Seagate SkyHawk'],
		['ST1000DM010-example', 'Seagate BarraCuda 3.5 (CMR)'],
		['ST8000DM004-example', 'Seagate BarraCuda 3.5 (SMR)'],
		['TOSHIBA HDWG51J', 'Toshiba N300/MN NAS HDD'],
		['TOSHIBA HDWG51JUZSVA', 'Toshiba N300/MN NAS HDD'],
		['TOSHIBA MN08ACA16T', 'Toshiba N300/MN NAS HDD'],
		['TOSHIBA MG09ACA18TEY', 'Toshiba MG09ACA... Enterprise Capacity HDD'],
		['MG09ACA12TA', 'Toshiba MG09ACA... Enterprise Capacity HDD'],
		['TOSHIBA MG10ACA20TE', 'Toshiba MG10ACA... Enterprise Capacity HDD'],
		['TOSHIBA MG11ACP24TE', 'Toshiba MG11 Cloud-scale Capacity HDD'],
	])('%s reaches its researched entry in %s', (model, name) => {
		expect(matchSpec(model).name).toBe(name);
		expect(describeDrive(model).researched).toBe(true);
		expect(variant(model)).not.toBeNull();
	});

	test.each([
		['WDC WD80EMAZ-example', 'Western Digital Ultrastar (He10/12)'],
		['WDC WD120EMFZ-example', 'Western Digital Red (CMR)'],
		['ST8000VN007-example', 'Seagate IronWolf'],
		['ST3000VN008-example', 'Seagate IronWolf'],
		['ST4000VN007-example', 'Seagate IronWolf'],
		['ST12000NT002-example', 'Seagate IronWolf Pro'],
		['ST8000NM001A-example', 'Seagate Exos 7E8'],
		['ST22000NM000E-example', 'Seagate Exos X20/X22'],
		['TOSHIBA HDWG740EZSTC', 'Toshiba N300/MN NAS HDD'],
		['HGST HUS728T8TALE6L1', 'HGST Ultrastar HC310/320'],
	])('%s keeps its family without borrowing neighbouring specifications', (model, name) => {
		expect(matchSpec(model).name).toBe(name);
		expect(describeDrive(model).researched).toBe(false);
		expect(variant(model)).toBeNull();
	});

	test('model scopes cannot extend upstream matching or accept partial model numbers', () => {
		expect(describeDrive('WDC WD86PURZ-example').generic).toBe(true);
		for (const model of ['TOSHIBA HDWG51Jextra', 'WDC WD40EFPX', 'prefix WDC WD40EFPX-example']) {
			expect(variant(model)).toBeNull();
		}
	});
});

test('WD85PURZ uses its own catalog column through the exact local match', () => {
	const profile = describeDrive('WDC WD85PURZ-example');
	expect(profile.name).toBe('Western Digital Purple (Pro)');
	expect(profile.variant?.wattage).toEqual({ ACTIVE: 5.3, IDLE: 4.7, STANDBY: 0.4, SLEEP: 0.4 });
	expect(profile.variant?.rpm).toBeUndefined();
});

test('CMR and SMR Red models use their own tables; legacy and modern overlays both remain reachable', () => {
	expect(variant('WDC WD40EFRX-example')?.wattage?.IDLE).toBe(3.3);
	expect(variant('WDC WD40EFAX-example')?.wattage?.IDLE).toBe(3.1);
	expect(variant('WDC WD40EFPX-example')?.wattage?.IDLE).toBe(3.1);
	expect(variant('WDC WD120EFGX-example')?.rpm).toBe(7200);
	expect(variant('WDC WD40EFAX-example')?.rpm).toBeUndefined();
});

test('MG11 capacity groups retain SATA values and omit unpublished standby power', () => {
	for (const [model, watts] of [
		['MG11ACA24TE', 4.35],
		['MG11ACA18TE', 4.16],
		['MG11ACA16TE', 3.66],
	] as const) {
		expect(variant(`TOSHIBA ${model}`)?.wattage?.IDLE_A).toBe(watts);
		expect(variant(`TOSHIBA ${model}`)?.wattage?.IDLE).toBeUndefined();
		expect(variant(`TOSHIBA ${model}`)?.wattage?.STANDBY).toBeUndefined();
	}
});

test('X300 catalog data does not establish coarse physical-state confidence', () => {
	const model = 'TOSHIBA HDWR51JUZSVA';
	const spec = matchSpec(model);
	expect(spec.name).toBe('Toshiba X300');
	expect(variant(model)).toMatchObject({ rpm: 7200, wattage: { ACTIVE: 7.48, IDLE_A: 4.14, STANDBY: 0.42 } });
	expect(resolveTierEntry('IDLE', spec).source).toBe('base');
	expect(describeDrive(model).researched).toBe(false);
});

test('documented Ultrastar STANDBY_Y still rotates; timeline uses the model tier', async () => {
	const { rawToTimelineState, POWER_STATE_BY_KEY } = await import('@spinwatch/shared');
	for (const model of ['HGST HUS726T6TALE6L4', 'WDC WUH721818ALE6L4', 'WUS721010ALE6L4', 'WDC WUH721414ALE6L4']) {
		const spec = matchSpec(model);
		expect(spec.power_mgmt).toBe('both');
		expect(resolveTierEntry('STANDBY_Y', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		const display = POWER_STATE_BY_KEY[rawToTimelineState('STANDBY_Y', 'low_power')];
		expect(display).toBeDefined();
		expect(display?.asleep).toBeFalsy();
		expect(resolveTierEntry('STANDBY_Z', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
	}
});

test('Seagate reserved EPC IDs and internal idle names do not become trusted state mappings', () => {
	const exos = matchSpec('ST16000NM001G-example');
	expect(resolveTierEntry('IDLE_C', exos).source).toBe('researched');
	expect(resolveTierEntry('STANDBY_Y', exos).source).toBe('fallback');
	for (const model of ['ST4000VN008-example', 'ST8000DM004-example', 'ST2000VX015-example']) {
		const spec = matchSpec(model);
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE', spec).source).toBe('researched');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	}
	expect(variant('ST8000DM004-example')?.wattage?.IDLE).toBeUndefined();
});
