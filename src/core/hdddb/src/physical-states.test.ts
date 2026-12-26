import { expect, test } from 'bun:test';
import { describeDrive, matchSpec, resolveTierEntry, resolveVariant } from './index';

test.each(['ST16000DM001', 'ST20000DM001', 'ST24000DM001'])(
	'%s consumer BarraCuda keeps rotating idle distinct from stopped standby and sleep',
	code => {
		const model = `${code}-3YX103`;
		const spec = matchSpec(model);
		expect(spec.name).toBe('Seagate BarraCuda 3.5 (CMR+HAMR)');
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		for (const state of ['STANDBY', 'SLEEP'])
			expect(resolveTierEntry(state, spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	},
);

test('consumer BarraCuda scopes preserve upstream suffixes and exclude undocumented capacities/generations', () => {
	for (const model of [
		'ST16000DM001-example',
		'ST16000DM001',
		'ST16000DM001-3YX133',
		'ST16000DM000-3YX103',
		'ST22000DM001-3YX103',
		'ST26000DM001-3YX103',
		'ST28000DM000-3YX103',
	])
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
});

test('SkyHawk AI generations use their own EPC evidence and power tables', () => {
	const current = describeDrive('ST32000VE000-example');
	expect(current.name).toBe('Seagate SkyHawk AI');
	expect(current.power_mgmt).toBe('epc');
	expect(current.variant?.wattage).toEqual({ ACTIVE: 8.2, IDLE: 6.7, STANDBY: 1.2, SLEEP: 1.2 });
	expect(resolveTierEntry('IDLE_C', matchSpec('ST32000VE000-example'))).toMatchObject({
		tier: 'low_power',
		source: 'researched',
	});
	expect(describeDrive('ST20000VE003-example').variant?.wattage).toEqual({ ACTIVE: 7.31, SLEEP: 1.09 });
	expect(describeDrive('ST16000VE004-example').variant?.wattage).toEqual({ ACTIVE: 6.984, STANDBY: 1.11, SLEEP: 1.11 });
	expect(describeDrive('ST12000VE003-example').variant?.wattage).toBeUndefined();
	expect(describeDrive('ST32000VE001-example').variant).toBeNull();
});

test('BarraCuda DM000 rotation reports apply only to observed part numbers', () => {
	for (const model of ['ST22000DM000-3Y6103', 'ST26000DM000-3Y8103']) {
		const profile = describeDrive(model);
		expect(profile.variant).toMatchObject({ rpm: 7200, source: 'community' });
		expect(profile.variant?.wattage).toBeUndefined();
		expect(profile.researched).toBe(false);
	}
	for (const model of ['ST22000DM000-3Y7103', 'ST26000DM000-3Y9103', 'ST28000DM000-3Y9103']) {
		expect(describeDrive(model).variant).toBeNull();
	}
});

test('Rev B adds the 12TB BarraCuda CMR model with rotating idle and stopped standby', () => {
	const model = 'ST12000DM003-example';
	const spec = matchSpec(model);
	expect(spec.name).toBe('Seagate BarraCuda 3.5 (CMR)');
	expect(resolveVariant(model, spec)).toMatchObject({
		rpm: 7200,
		wattage: { ACTIVE: 8.958, STANDBY: 1.22, SLEEP: 1.22 },
	});
	expect(resolveVariant(model, spec)?.wattage?.IDLE).toBeUndefined();
	expect(resolveTierEntry('IDLE', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
	expect(resolveTierEntry('STANDBY', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
	expect(describeDrive('ST12000DM0030-example').generic).toBe(true);
});

test('4TB CMR BarraCuda has documented power modes without a guessed RPM or generic idle wattage', () => {
	const model = 'ST4000DM005-example';
	const spec = matchSpec(model);
	expect(spec.name).toBe('Seagate BarraCuda 3.5 (CMR)');
	expect(resolveVariant(model, spec)?.rpm).toBeUndefined();
	expect(resolveTierEntry('IDLE', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
	expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
});

test('small SMR BarraCudas gain explicit physical RPM without treating low-power idle as generic idle or reduced RPM', () => {
	for (const code of ['ST8000DM004', 'ST6000DM003', 'ST4000DM004', 'ST3000DM007', 'ST2000DM005']) {
		const model = `${code}-example`;
		const spec = matchSpec(model);
		expect(resolveVariant(model, spec)?.wattage?.IDLE).toBeUndefined();
		expect(resolveTierEntry('IDLE', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	}
});

test('older desktop BarraCuda SED power is not copied from standard models or arithmetically adjusted', () => {
	const sed = 'ST3000DM009-example';
	const spec = matchSpec(sed);
	expect(resolveVariant(sed, spec)?.wattage).toBeUndefined();
	expect(resolveTierEntry('IDLE', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
	for (const code of ['ST3000DM008', 'ST1000DM010', 'ST500DM009']) {
		const model = `${code}-example`;
		const value = resolveVariant(model, matchSpec(model));
		expect(value?.wattage?.ACTIVE).toBeGreaterThan(0);
		expect(value?.wattage?.IDLE).toBeUndefined();
	}
	for (const code of ['ST2000DM006', 'ST2000DM007']) {
		const model = `${code}-example`;
		expect(resolveVariant(model, matchSpec(model))?.wattage).toBeUndefined();
	}
});

test.each(['WD6001FZWX', 'WD5001FZWX', 'WD4004FZWX', 'WD3003FZEX'] as const)(
	'%s older Black desktop has its own watts without inheriting a newer generation profile',
	code => {
		const model = `WDC ${code}-example`;
		const spec = matchSpec(model);
		expect(spec.name).toBe('Western Digital Black');
		expect(resolveVariant(model, spec)?.rpm).toBeUndefined();
		expect(spec.states).toBeUndefined();
	},
);

test.each([
	'HDWR51J',
	'HDWR31G',
	'HDWR31E',
	'HDWR21E',
	'HDWR21C',
	'HDWR11A',
	'HDWR480',
	'HDWR180',
	'HDWR460',
	'HDWR440',
] as const)('%s X300 keeps active idle and standby separate without assigning coarse-state confidence', code => {
	for (const model of [`TOSHIBA ${code}`, `TOSHIBA ${code}UZSVA`]) {
		const spec = matchSpec(model);
		const value = resolveVariant(model, spec);
		expect(spec.name).toBe('Toshiba X300');
		expect(value?.wattage?.IDLE).toBeUndefined();
		expect(value?.wattage?.SLEEP).toBeUndefined();
		expect(spec.states).toBeUndefined();
	}
});

test.each(['HDWE150', 'HDWE160', 'HDWF180'])(
	'%s older X300 US desktop codes and documented retail aliases share their own power table',
	code => {
		for (const suffix of ['', 'XZSTA', 'EZSTA']) {
			const model = `TOSHIBA ${code}${suffix}`;
			const spec = matchSpec(model);
			expect(spec.name).toBe('Toshiba X300');
			expect(spec.states).toBeUndefined();
		}
	},
);

test('older 4TB X300 does not substitute low-power or active-idle measurements for generic IDLE', () => {
	const model = 'TOSHIBA HDWE140';
	const spec = matchSpec(model);
	expect(spec.states).toBeUndefined();
});

test.each(['DT02ABA600', 'DT02ABA400', 'DT02ABA200', 'DT02ACA200'] as const)(
	'%s consumer/OEM DT02 desktop model uses its own generation and capacity table',
	code => {
		const model = `TOSHIBA ${code}`;
		const spec = matchSpec(model);
		expect(spec.name).toBe('Toshiba 3.5" DT02 series Desktop HDD');
		expect(spec.states).toBeUndefined();
	},
);

test('500GB P300 speed is documented for the base code and US/bulk part numbers without borrowing larger-model watts', () => {
	for (const suffix of ['', 'UZSVA', 'XZSTA']) {
		const model = `TOSHIBA HDWD105${suffix}`;
		const spec = matchSpec(model);
		expect(spec.name).toBe('Toshiba P300 (CMR)');
		expect(resolveVariant(model, spec)?.wattage).toBeUndefined();
	}
});

test('consumer desktop tables exclude unlisted OEM, surveillance and newer-model aliases', () => {
	for (const model of [
		'TOSHIBA DT02ABA600V',
		'TOSHIBA DT02ACA200V',
		'TOSHIBA DT02ACA400',
		'TOSHIBA HDWE160UZSVA',
		'TOSHIBA HDWE160extra',
		'WDC WD6002FZWX-example',
	])
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
});

test.each([
	'WD80EAZZ',
	'WD60EZAX',
	'WD40EZAX',
	'WD30EZAX',
	'WD60EZAZ',
	'WD40EZAZ',
	'WD30EZAZ',
	'WD20EARZ',
	'WD10EARZ',
	'WD20EZBX',
	'WD20EZAZ',
	'WD10EZRZ',
	'WD5000AZRZ',
	'WD10EZEX',
	'WD60EZRZ',
	'WD50EZRZ',
	'WD30EZRZ',
	'WD20EZRZ',
] as const)('%s desktop Blue keeps its own model table without claiming advanced-state research', code => {
	const model = `WDC ${code}-example`;
	const spec = matchSpec(model);
	expect(spec.name).toMatch(/^Western Digital Blue \((CMR|SMR)\)$/);
	expect(spec.power_mgmt).toBe('unknown');
	expect(spec.states).toBeUndefined();
});

test.each([
	'WD101FZBX',
	'WD8002FZBX',
	'WD6004FZBX',
	'WD8001FZBX',
	'WD8002FZWX',
	'WD6004FZWX',
	'WD6003FZBX',
	'WD4006FZBX',
	'WD4005FZBX',
	'WD2003FZEX',
	'WD1003FZEX',
	'WD5003AZEX',
] as const)('%s desktop Black does not borrow neighbouring generation or model-code watts', code => {
	const model = `WDC ${code}-example`;
	const spec = matchSpec(model);
	expect(spec.name).toBe(code === 'WD5003AZEX' ? 'Western Digital Caviar Black' : 'Western Digital Black');
	expect(spec.power_mgmt).toBe('unknown');
	expect(spec.states).toBeUndefined();
});

test('newer Black model has its own power table; desktop tables exclude laptops and unrelated drives', () => {
	const model = 'WDC WD102FZBX-example';
	const spec = matchSpec(model);
	expect(spec.name).toBe('Western Digital Black');
	expect(resolveVariant(model, spec)?.wattage).toEqual({ ACTIVE: 8.8, IDLE: 8.2, STANDBY: 0.3, SLEEP: 0.3 });
	for (const other of [
		'WDC WD10SPZX-example',
		'WDC WD10SPSX-example',
		'WDC WD5000LPLX-example',
		'WDC WD80EMAZ-example',
		'WDC WD80EAZZ',
		'prefix WDC WD80EAZZ-example',
	]) {
		expect(resolveVariant(other, matchSpec(other))).toBeNull();
	}
});

test('Blue catalog revisions with conflicting watts retain RPM without selecting an arbitrary power table', () => {
	const model = 'WDC WD5000AZLX-example';
	const spec = matchSpec(model);
	expect(spec.name).toBe('Western Digital Blue (CMR)');
	expect(resolveVariant(model, spec)?.wattage).toBeUndefined();
	expect(spec.states).toBeUndefined();
});

test('4TB Blue catalog revisions retain agreeing stopped-state watts without selecting conflicting active/idle estimates', () => {
	const model = 'WDC WD40EZRZ-example';
	const spec = matchSpec(model);
	expect(spec.name).toBe('Western Digital Blue (CMR)');
	expect(resolveVariant(model, spec)?.rpm).toBeUndefined();
	expect(spec.states).toBeUndefined();
});

test.each([
	['HDWD130', 'CMR'],
	['HDWD120', 'CMR'],
	['HDWD110', 'CMR'],
	['HDWD260', 'SMR'],
	['HDWD240', 'SMR'],
	['HDWD220', 'SMR'],
] as const)('%s P300 keeps active-idle separate from generic idle and unpublished sleep power', (code, kind) => {
	for (const model of [`TOSHIBA ${code}`, `TOSHIBA ${code}UZSVA`]) {
		const spec = matchSpec(model);
		expect(spec.name).toBe(`Toshiba P300 (${kind})`);
		expect(spec.power_mgmt).toBe('unknown');
		expect(spec.states).toBeUndefined();
	}
});

test('P300 research does not widen the upstream matcher or claim undocumented packaging/model equivalence', () => {
	for (const model of ['TOSHIBA HDWD340UZSVA', 'TOSHIBA HDWD260extra', 'TOSHIBA HDWD260UZSVC']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test.each(['ST8000DX001', 'ST4000DX005'] as const)(
	'%s FireCuda HDD uses detailed EPC measurements without inheriting SSHD data',
	code => {
		const model = `${code}-example`;
		const spec = matchSpec(model);
		expect(spec.name).toBe('Seagate FireCuda 3.5');
		expect(spec.power_mgmt).toBe('epc');
		for (const state of ['IDLE_A', 'IDLE_B'])
			expect(resolveTierEntry(state, spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Z', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
		for (const state of ['ACTIVE', 'IDLE', 'STANDBY', 'STANDBY_Y', 'SLEEP'])
			expect(resolveTierEntry(state, spec).source).toBe('fallback');
	},
);

test.each(['ST2000DX002', 'ST1000DX002'] as const)(
	'%s FireCuda SSHD has its own physical modes without assuming unconditional idle watts or EPC',
	code => {
		const model = `${code}-example`;
		const spec = matchSpec(model);
		expect(spec.name).toBe('Seagate FireCuda 3.5 SSHD');
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		for (const state of ['STANDBY', 'SLEEP'])
			expect(resolveTierEntry(state, spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	},
);

test('Desktop SSHD retains the older 4 TB model and omits inconsistent 1 TB operating figures', () => {
	const model = 'ST4000DX001-example';
	const spec = matchSpec(model);
	expect(spec.name).toBe('Seagate Desktop SSHD');
	expect(resolveVariant(model, spec)).toMatchObject({ rpm: 5900, wattage: { ACTIVE: 7.5, IDLE: 6.2 } });
	expect(resolveTierEntry('STANDBY', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
	for (const one of ['ST1000DX001-example', 'ST1000DX002-example']) {
		expect(resolveVariant(one, matchSpec(one))).toMatchObject({ rpm: 7200, wattage: { STANDBY: 0.63, SLEEP: 0.63 } });
		expect(resolveVariant(one, matchSpec(one))?.wattage?.ACTIVE).toBeUndefined();
	}
});

test('Desktop HDD.15 keeps exact-part RPM and APM evidence separate from the catalog power table', () => {
	const observed = 'ST6000DM001-1XY17Z';
	expect(matchSpec(observed).power_mgmt).toBe('apm');
	expect(resolveVariant(observed, matchSpec(observed))).toMatchObject({ rpm: 7200, wattage: { IDLE: 7.6 } });

	const otherPart = 'ST6000DM001-example';
	expect(matchSpec(otherPart).power_mgmt).toBe('unknown');
	const otherVariant = resolveVariant(otherPart, matchSpec(otherPart));
	expect(otherVariant?.rpm).toBeUndefined();
	expect(otherVariant?.wattage).toEqual({ IDLE: 7.6, STANDBY: 0.6, SLEEP: 0.6 });

	const earlier = 'ST5000DM000-1FK178';
	expect(resolveVariant(earlier, matchSpec(earlier))).toMatchObject({ rpm: 5980, wattage: { ACTIVE: 7.5, IDLE: 5 } });
	for (const [model, rpm] of [
		['ST4000DM000-1F2168', 5900],
		['ST4000DM000-2AE166', 5980],
	] as const) {
		const variant = resolveVariant(model, matchSpec(model));
		expect(variant?.rpm).toBe(rpm);
		expect(variant?.wattage).toBeUndefined();
	}
});

test('Barracuda LP and Green preserve verified rotation and avoid unreliable idle values', () => {
	const lp = 'ST32000542AS';
	const lpSpec = matchSpec(lp);
	expect(lpSpec.name).toBe('Seagate Barracuda LP');
	expect(resolveVariant(lp, lpSpec)?.rpm).toBe(5900);
	expect(resolveVariant(lp, lpSpec)?.wattage).toBeUndefined();
	expect(resolveTierEntry('STANDBY', lpSpec)).toMatchObject({ tier: 'sleep', source: 'researched' });

	const green = 'ST2000DL003-9VT166';
	const greenSpec = matchSpec(green);
	expect(greenSpec.name).toBe('Seagate Barracuda Green (AF)');
	expect(resolveVariant(green, greenSpec)).toMatchObject({ rpm: 5900, wattage: { ACTIVE: 5.8, STANDBY: 0.5 } });
	expect(resolveVariant(green, greenSpec)?.wattage?.IDLE).toBeUndefined();
});

test('7200 RPM SMR BarraCuda does not equate internal low-power idle with EPC IDLE_C or generic idle watts', () => {
	const model = 'ST2000DM008-example';
	const spec = matchSpec(model);
	expect(spec.name).toBe('Seagate BarraCuda 3.5 (SMR)');
	expect(spec.power_mgmt).toBe('unknown');
	expect(resolveTierEntry('IDLE', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
	expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	for (const other of ['ST8000DX005-example', 'ST2000LX001-example', 'ST2000DM008']) {
		expect(resolveVariant(other, matchSpec(other))).toBeNull();
	}
});

test('Hitachi 7K1000.C and A7K2000 preserve model-specific active and idle wattage', () => {
	const profiles = [
		['Hitachi HDS721010CLA632', 'Hitachi Deskstar 7K1000.C', 8.4, 4.4],
		['HDS721050CLA662', 'Hitachi Deskstar 7K1000.C', undefined, 3.6],
		['HUA722010CLA630', 'Hitachi Ultrastar A7K2000', 8.6, 4.4],
		['Hitachi HUA722050CLA331', 'Hitachi Ultrastar A7K2000', undefined, undefined],
		['Hitachi HCS721010CLA332', 'Hitachi CinemaStar 7K1000.C', 8.4, 4.4],
		['HCS721032CLA382', 'Hitachi CinemaStar 7K1000.C', undefined, 3.6],
		['HCS721050CLA382', 'Hitachi CinemaStar 7K1000.C', undefined, undefined],
	] as const;
	for (const [model, name, active, idle] of profiles) {
		const spec = matchSpec(model);
		expect(spec.name).toBe(name);
		expect(spec.power_mgmt).toBe('apm');
		const variant = resolveVariant(model, spec);
		expect(variant).toMatchObject({ rpm: 7200, wattage: { STANDBY: 0.9, SLEEP: 0.9 } });
		expect(variant?.wattage?.ACTIVE).toBe(active);
		expect(variant?.wattage?.IDLE).toBe(idle);
		expect(resolveTierEntry('STANDBY', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	}
	for (const model of ['Hitachi HUA722020ALA330', 'HDS721010CLA330', 'HCS721050CLA682']) {
		expect(describeDrive(model).researched).toBe(false);
	}
});

test('Deskstar 7K4000 Idle C spins at full speed and Standby Y reduces speed', () => {
	for (const model of ['Hitachi HDS724040ALE640', 'HGST HDS724030ALE640']) {
		const spec = matchSpec(model);
		expect(spec.name).toBe('Hitachi/HGST Deskstar 7K4000');
		expect(spec.power_mgmt).toBe('both');
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Y', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY', spec).source).toBe('fallback');
		expect(resolveVariant(model, spec)?.wattage).toMatchObject({ IDLE_C: 5.7, STANDBY_Y: 4.6, STANDBY_Z: 1 });
	}
});

test('IDLE_C means different physical spindle behaviour on documented generations', () => {
	for (const model of [
		'Hitachi HUA723030ALA640',
		'HUA723020ALA641',
		'Hitachi HDS723030ALA640',
		'HGST HUS724040ALE640',
		'HUS724020ALE641',
	]) {
		const spec = matchSpec(model);
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Y', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Z', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
		expect(resolveTierEntry('IDLE_A', spec).source).toBe('fallback');
	}
	for (const model of ['ST16000NM001G-example', 'HGST HUS726T6TALE6L4', 'WDC WUH721818ALE6L4']) {
		expect(resolveTierEntry('IDLE_C', matchSpec(model))).toMatchObject({ tier: 'low_power', source: 'researched' });
	}
});

test('coarse readings do not inherit confidence from precise Ultrastar power-condition mappings', () => {
	for (const model of ['HGST HUS724040ALE640', 'HGST HUS726T6TALE6L4', 'WDC WUH721818ALE6L4']) {
		const spec = matchSpec(model);
		for (const state of ['ACTIVE', 'ACTIVE or IDLE', 'IDLE']) {
			expect(resolveTierEntry(state, spec)).toMatchObject({ tier: 'spinning', source: 'fallback' });
		}
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('researched');
	}
	for (const model of ['HUA723030ALA640', 'HGST HUS724040ALE640']) {
		expect(resolveTierEntry('STANDBY', matchSpec(model)).source).toBe('fallback');
		expect(resolveTierEntry('STANDBY_Z', matchSpec(model)).source).toBe('researched');
	}
	for (const model of ['HGST HUS724040ALA640', 'HGST HUS724045ALE640']) {
		expect(describeDrive(model).researched).toBe(false);
	}
});

test('a shared legacy manual does not spread mappings to unlisted Deskstar models', () => {
	for (const model of ['Hitachi HDS723020BLA642', 'Hitachi HDS723015BLA642', 'Hitachi HDS723030BLE640']) {
		expect(matchSpec(model).name).toBe('Hitachi Deskstar 7K3000');
		expect(describeDrive(model).researched).toBe(false);
	}
});

test('MG09 uses the typical read/write figure for each capacity', () => {
	for (const [model, active] of [
		['MG09ACA18TE', 8.35],
		['MG09ACA14TE', 7.96],
		['MG09ACA12TE', 7.43],
	] as const) {
		const full = `TOSHIBA ${model}`;
		const spec = matchSpec(full);
		const variant = resolveVariant(full, spec);
		expect(variant?.wattage?.ACTIVE).toBe(active);
		expect(variant?.wattage?.SLEEP).toBeUndefined();
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
		expect(resolveTierEntry('STANDBY', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
	}
});

test('Lenovo MG09 recognition follows the documented FRU and preserves the standard power table', () => {
	const model = 'MG09ACA12TE          01GV181EXAMPLE1LEN';
	const profile = describeDrive(model);
	expect(profile.name).toBe('Toshiba MG09ACA... Enterprise Capacity HDD');
	expect(profile.variant?.rpm).toBe(7200);
	expect(profile.variant?.wattage).toBeUndefined();
	expect(describeDrive(model.replace('01GV181', '99ZZ999')).variant).toBeNull();
	expect(describeDrive('MG09ACA12TE').variant?.wattage?.IDLE_A).toBe(3.3);
});

test('MG08 uses the SATA idle row and does not inherit unestablished mode capabilities', () => {
	for (const model of ['TOSHIBA MG08ACA14TE', 'TOSHIBA MG08ACA16TEY', 'TOSHIBA MG08ACP16TA', 'TOSHIBA MG08ACP16TE']) {
		const spec = matchSpec(model);
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_A', spec).source).toBe('fallback');
		expect(resolveVariant(model, spec)?.wattage).toEqual({ ACTIVE: 7.63, IDLE_A: 4 });
	}
	for (const model of ['TOSHIBA MG08SCA16TE', 'TOSHIBA MG08ACP14TE', 'TOSHIBA MG08ACP16TEY']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('Deskstar generations use exact model suffixes and their own idle values', () => {
	for (const model of ['HDN726040ALE614', 'HDN726060ALE614', 'HDN728080ALE604'] as const) {
		const full = `HGST ${model}`;
		const v = resolveVariant(full, matchSpec(full));
		expect(v?.wattage?.ACTIVE).toBeUndefined();
		expect(v?.wattage?.STANDBY).toBeUndefined();
	}
	expect(resolveVariant('HGST HDN724040ALE614', matchSpec('HGST HDN724040ALE614'))).toBeNull();
	expect(describeDrive('HGST HDN726040ALE614').power_mgmt).toBe('unknown');
});

test('ordinary IronWolf EPC support is scoped to the documented model', () => {
	const spec = matchSpec('ST8000VN004-example');
	expect(spec.power_mgmt).toBe('epc');
	expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
	expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
	expect(matchSpec('ST8000VN0022-example').power_mgmt).toBe('unknown');
	expect(describeDrive('ST6000VN001-example').power_mgmt).toBe('unknown');
});

test('per-model IronWolf figures do not leak through shared capacity tables', () => {
	for (const model of ['ST3000VN007', 'ST4000VN008', 'ST6000VN0033', 'ST8000VN0022'] as const) {
		const full = `${model}-example`;
	}
	const catalogOnly = describeDrive('ST6000VN001-example');
	expect(catalogOnly.states.find(s => s.state === 'IDLE_C')?.source).toBe('fallback');
});

test('regular IronWolf EPC generations keep their own power tables', () => {
	for (const [model, active] of [
		['ST18000VN000', 8.02],
		['ST16000VN001', 8.65],
		['ST14000VN0008', 7.32],
		['ST12000VN0008', 7.32],
		['ST10000VN0008', 7.32],
		['ST12000VN0007', 7.91],
		['ST10000VN0004', 7.91],
	] as const) {
		const full = `${model}-example`;
		const spec = matchSpec(full);
		const watts = resolveVariant(full, spec)?.wattage;
		expect(spec.power_mgmt).toBe('epc');
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(watts?.SLEEP).toBeUndefined();
		expect(watts?.ACTIVE).toBe(active);
		expect(spec.notes).toContain('equal-weight mean');
	}
});

test('X22 SATA and documented SkyHawk AI models do not lend power data to their neighbours', () => {
	for (const [model, active] of [
		['ST22000NM001E', 8.1],
		['ST20000NM004E', 8.1],
		['ST14000VE0008', 7.32],
	] as const) {
		const full = `${model}-example`;
		const spec = matchSpec(full);
		const watts = resolveVariant(full, spec)?.wattage;
		expect(spec.power_mgmt).toBe('epc');
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
		expect(watts?.SLEEP).toBeUndefined();
		expect(watts?.ACTIVE).toBe(active);
	}
	for (const model of ['ST22000NM000E', 'ST22000NM004E', 'ST20000NM001E', 'ST16000NM001E', 'ST8000VE002']) {
		expect(describeDrive(`${model}-example`).researched).toBe(false);
		expect(resolveVariant(`${model}-example`, matchSpec(`${model}-example`))).toBeNull();
	}
});

test('SkyHawk AI keeps contradictory standby estimates absent and explicit sleep watts model-specific', () => {
	for (const model of ['ST10000VE0008-example', 'ST12000VE0008-example']) {
		const spec = matchSpec(model);
		expect(spec.power_mgmt).toBe('epc');
		expect(resolveTierEntry('STANDBY_Z', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
		const watts = resolveVariant(model, spec)?.wattage;
		expect(watts?.ACTIVE).toBe(7.32);
		expect(watts?.STANDBY).toBeUndefined();
	}
	const model = 'ST16000VE000-example';
	const spec = matchSpec(model);
	expect(spec.power_mgmt).toBe('epc');
	expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
});

test('earlier SkyHawk AI models keep their power tables separate by model code', () => {
	const ve001 = 'ST8000VE001-3AU101';
	const spec = matchSpec(ve001);
	expect(spec.name).toBe('Seagate SkyHawk AI');
	expect(spec.power_mgmt).toBe('epc');
	expect(resolveVariant(ve001, spec)?.wattage).toEqual({ ACTIVE: 8.73, IDLE: 7.76, STANDBY: 0.96, SLEEP: 0.96 });
	for (const model of ['ST8000VE0004-example', 'ST10000VE0004-example']) {
		const entry = matchSpec(model);
		expect(entry.power_mgmt).toBe('epc');
		expect(resolveTierEntry('IDLE_C', entry)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveVariant(model, entry)?.wattage).toEqual({ ACTIVE: 7.75, IDLE_A: 4.94, IDLE_B: 3.41, IDLE_C: 2.74 });
	}
});

test('X24 capacity tables retain verified figures for the documented model codes', () => {
	for (const model of ['ST24000NM002H', 'ST20000NM002H', 'ST16000NM002H', 'ST12000NM002H', 'ST10000NM021H']) {
		const full = `${model}-example`,
			spec = matchSpec(full);
		expect(spec.power_mgmt).toBe('epc');
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
	}
	const watts = (model: string) => resolveVariant(model, matchSpec(model))?.wattage;
	expect(watts('ST12000NM002H-example')?.IDLE_A).toBeUndefined();
	expect(watts('ST12000NM002H-example')?.STANDBY).toBe(1.18);
	expect(watts('ST16000NM002H-example')?.STANDBY).toBeUndefined();
	expect(watts('ST24000NM002H-example')?.STANDBY).toBe(1.09);
	expect(watts('ST24000NM002H-example')?.ACTIVE).toBe(8.17);
	expect(watts('ST16000NM002H-example')?.ACTIVE).toBe(7.79);
	expect(watts('ST12000NM002H-example')?.ACTIVE).toBe(7.56);
	const ten = 'ST10000NM021H';
	expect(matchSpec(ten).name).toBe('Seagate Exos X24');
	expect(resolveVariant(ten, matchSpec(ten))?.rpm).toBe(7200);
	expect(watts(ten)).toEqual(watts('ST12000NM002H-example'));
	expect(describeDrive('ST10000NM022H-example').generic).toBe(true);
});

test('Exos X SMR models use their own documented power conditions', () => {
	const model = 'ST36000NM001M';
	const spec = matchSpec(model);
	expect(spec.name).toBe('Seagate Exos X (SMR)');
	expect(spec.power_mgmt).toBe('epc');
	expect(resolveTierEntry('STANDBY_Z', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
	expect(resolveVariant(model, spec)).toMatchObject({ rpm: 7200, wattage: { IDLE_A: 6.476, STANDBY_Z: 1.011 } });
	const thirty = 'ST30000NM011F-example';
	expect(resolveVariant(thirty, matchSpec(thirty))?.wattage).toEqual({
		IDLE: 7.135,
		IDLE_C: 3.193,
		STANDBY: 1.22,
		STANDBY_Z: 1.22,
	});
	const thirtyTwo = 'ST32000NM001F-example';
	expect(resolveVariant(thirtyTwo, matchSpec(thirtyTwo))?.wattage).toBeUndefined();
	expect(describeDrive('ST36000NM002M-example').generic).toBe(true);
});

test('pre-IronWolf NAS HDD profiles preserve shared model-number power ambiguities', () => {
	for (const model of ['ST2000VN000', 'ST3000VN000', 'ST4000VN000', 'ST4000VN003', 'ST6000VN0021', 'ST8000VN0002']) {
		const full = `${model}-example`,
			spec = matchSpec(full);
		expect(spec.name).toBe('Seagate NAS HDD');
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		expect(resolveTierEntry('STANDBY', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	}
	const watts = (model: string) => resolveVariant(model, matchSpec(model))?.wattage;
	for (const model of ['ST3000VN000', 'ST4000VN000']) {
		expect(watts(`${model}-example`)).toBeUndefined();
	}
	expect(watts('ST2000VN000-example')).toEqual({ IDLE: 3.56, STANDBY: 0.5, SLEEP: 0.5 });
	expect(watts('ST4000VN003-example')).toEqual({ IDLE: 3.2, STANDBY: 0.25, SLEEP: 0.25 });
	expect(watts('ST8000VN0002-example')).toEqual({ STANDBY: 0.6, SLEEP: 0.6 });
	expect(describeDrive('ST4000VN0002-example').researched).toBe(false);
	expect(describeDrive('ST8000VN0012-example').researched).toBe(false);
});

test('small IronWolf Pro capacities use their documented EPC power blocks', () => {
	for (const [model, active] of [
		['ST8000NE001', 10.13],
		['ST6000NE000', 10.13],
		['ST4000NE001', 9],
		['ST2000NE001', 7.74],
	] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full);
		expect(spec.power_mgmt).toBe('epc');
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
		const watts = resolveVariant(full, spec)?.wattage;
		expect(watts?.ACTIVE).toBe(active);
		expect(watts?.SLEEP).toBeUndefined();
	}
});

test('MN NAS models get exact numeric data without inheriting enterprise EPC claims', () => {
	for (const model of [
		'MN04ACA400',
		'MN06ACA600',
		'MN06ACA800',
		'MN06ACA10T',
		'MN07ACA12T',
		'MN07ACA14T',
		'MN08ACA14T',
		'MN08ACA16T',
	] as const) {
		const full = `TOSHIBA ${model}`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(v?.wattage?.STANDBY).toBeUndefined();
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE', spec).source).toBe('researched');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	}
	expect(describeDrive('TOSHIBA MN08ACA16Textra').researched).toBe(false);
	expect(describeDrive('TOSHIBA MN08ADA800').researched).toBe(false);
	expect(matchSpec('TOSHIBA MG07ACA14TE').power_mgmt).toBe('unknown');
});

test('Enterprise NAS branding does not erase model-generation differences', () => {
	const epc = matchSpec('ST8000NE0001-example');
	expect(epc.name).toBe('Seagate Enterprise NAS HDD');
	expect(epc.power_mgmt).toBe('epc');
	expect(epc.notes).toContain('C 10 min');
	expect(resolveTierEntry('IDLE_C', epc)).toMatchObject({ tier: 'low_power', source: 'researched' });
	for (const model of ['ST5000VN0001', 'ST6000VN0011', 'ST4000VN0011', 'ST3000VN0001', 'ST2000VN0011'] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full);
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	}
	const ambiguous = describeDrive('ST6000VN0001-example');
	expect(ambiguous.power_mgmt).toBe('unknown');
	expect(ambiguous.variant?.wattage).toBeUndefined();
	expect(describeDrive('ST8000NE0011-example').researched).toBe(false);
});

test('v6 IronWolf Pro does not infer feature support from the 2TB numeric idle table', () => {
	for (const model of ['ST8000NE0021', 'ST4000NE0025'] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full);
		expect(spec.power_mgmt).toBe('epc');
		expect(spec.notes).toContain('not enabled by default');
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
	}
	const model = 'ST2000NE0025-example',
		spec = matchSpec(model);
	expect(spec.power_mgmt).toBe('unknown');
	expect(resolveTierEntry('IDLE_C', spec).source).toBe('base');
	expect(describeDrive('ST6000NE0021-example').generic).toBe(true);
	expect(describeDrive('ST2000NE0035-example').generic).toBe(true);
});

test('helium IronWolf Pro suffixes keep their own power blocks', () => {
	for (const model of [
		'ST10000NE0004',
		'ST8000NE0004',
		'ST18000NE000',
		'ST16000NE000',
		'ST14000NE0008',
		'ST12000NE0008',
		'ST10000NE0008',
	] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full);
		expect(spec.power_mgmt).toBe('epc');
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveVariant(full, spec)?.wattage?.SLEEP).toBeUndefined();
	}
});

test('current NT models use the corrected manual timer scope without borrowing a 24TB suffix', () => {
	for (const model of ['ST24000NT002', 'ST20000NT001', 'ST16000NT001', 'ST12000NT001']) {
		const full = `${model}-example`,
			spec = matchSpec(full);
		expect(spec.power_mgmt).toBe('epc');
		expect(spec.notes).toContain('C 10 min');
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
	}
	const full = 'ST24000NT002-example',
		spec = matchSpec(full);
	expect(describeDrive('ST24000NT001-example').researched).toBe(false);
});

test('Synology Plus NAS drives do not inherit IronWolf EPC or replacement-model data', () => {
	for (const model of ['HAT3300-2T', 'HAT3300-4T', 'HAT3300-6T', 'HAT3300-12T'] as const) {
		const full = `Synology ${model}`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe('Seagate IronWolf');
		expect(spec.power_mgmt).toBe('unknown');
		expect(v?.wattage?.STANDBY).toBeUndefined();
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	}
	for (const model of ['Synology HAT3300-8T', 'Synology HAT3310-12T', 'Synology HAT3320-8T']) {
		expect(describeDrive(model).researched).toBe(false);
	}
});

test('recent HAMR profiles retain the strict upstream suffix and their longer wake note', () => {
	for (const model of ['ST32000NT000', 'ST30000NT011', 'ST28000NT000', 'ST24000NT031']) {
		const full = `${model}-XXX103`,
			spec = matchSpec(full);
		expect(spec.name).toBe('Seagate IronWolf Pro (HAMR)');
		expect(spec.power_mgmt).toBe('epc');
		expect(spec.notes).toContain('60 seconds maximum');
		expect(spec.notes).toContain('C 10 min');
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
	}
	expect(describeDrive('ST32000NT000-XXX104').researched).toBe(false);
	expect(describeDrive('ST24000NT031-example').researched).toBe(false);
});

test('20/22TB NT values stay capacity-specific without borrowing the shared 24TB measurement block', () => {
	for (const model of ['ST20000NT001', 'ST22000NT001'] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full);
		expect(spec.notes).toContain(model === 'ST20000NT001' ? 'C 10 min' : 'C: 4 min');
	}
});

test('the later 6TB Pro suffix has its own EPC block while the catalog-only 8TB keeps default confidence', () => {
	const six = 'ST6000NE0023-example',
		spec = matchSpec(six);
	expect(spec.power_mgmt).toBe('epc');
	expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
	expect(resolveVariant(six, spec)?.wattage?.STANDBY).toBeUndefined();
	expect(describeDrive('ST6000NE0021-example').generic).toBe(true);
	const eight = 'ST8000NE0008-example',
		eightSpec = matchSpec(eight);
	expect(eightSpec.power_mgmt).toBe('unknown');
	expect(resolveTierEntry('IDLE_C', eightSpec).source).toBe('base');
});

test('N300 detailed standby rows stay separate from sleep, OEM aliases and neighbouring generations', () => {
	for (const model of [
		'HDWG62C',
		'HDWG62A',
		'HDWG71A',
		'HDWG780',
		'HDWG480',
		'HDWN180',
		'HDWG760',
		'HDWN160',
		'HDWG740',
		'HDWG440',
	] as const) {
		const full = `TOSHIBA ${model}`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(v?.wattage?.IDLE_A).toBeGreaterThan(0);
		expect(v?.wattage?.IDLE).toBeUndefined();
		expect(v?.wattage?.SLEEP).toBeUndefined();
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_A', spec).source).toBe('fallback');
	}
	expect(resolveVariant('TOSHIBA HDWG740UZSVA', matchSpec('TOSHIBA HDWG740UZSVA'))).toBeNull();
	expect(describeDrive('TOSHIBA HDWG51BUZSVA').generic).toBe(true);
	expect(resolveVariant('TOSHIBA MN08ACA16T', matchSpec('TOSHIBA MN08ACA16T'))?.wattage?.STANDBY).toBeUndefined();
});

test('HC560 generation B distinguishes full and reduced RPM without trusting coarse idle reports', () => {
	for (const model of ['WUH722020BLE6L1', 'WDC WUH722020BLE6L4', 'WDC  WUH722020BLE6L4']) {
		const spec = matchSpec(model);
		expect(spec.name).toBe('Western Digital Ultrastar DC HC560');
		expect(spec.power_mgmt).toBe('both');
		for (const state of ['IDLE_A', 'IDLE_B']) {
			expect(resolveTierEntry(state, spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		}
		for (const state of ['IDLE_C', 'STANDBY_Y']) {
			expect(resolveTierEntry(state, spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		}
		for (const state of ['STANDBY', 'STANDBY_Z', 'SLEEP']) {
			expect(resolveTierEntry(state, spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
		}
		for (const state of ['ACTIVE', 'IDLE', 'ACTIVE or IDLE']) {
			expect(resolveTierEntry(state, spec).source).toBe('fallback');
		}
		expect(spec.notes).toContain('maximum 30 s');
	}
});

test('HC560 research does not cross generations, interfaces, pin configurations or white-label models', () => {
	const earlier = 'WDC WUH722020ALE6L4',
		spec = matchSpec(earlier);
	expect(spec.power_mgmt).toBe('unknown');
	expect(resolveTierEntry('IDLE_C', spec).source).toBe('base');
	for (const model of ['WDC WD200EDGZ-example', 'WUH722020BLE6L0', 'WUH722020BLN6L4', 'WUH722020BL5204']) {
		const unscoped = matchSpec(model);
		expect(unscoped.power_mgmt).toBe('unknown');
		expect(resolveVariant(model, unscoped)).toBeNull();
		expect(describeDrive(model).researched).toBe(false);
	}
});

test('dedicated 10TB and 12TB Pro designs use their own power blocks and recovery times', () => {
	for (const [model, wake] of [
		['ST10000NE000-example', '23 seconds typical'],
		['ST12000NE0007-example', '20 seconds typical'],
	] as const) {
		const spec = matchSpec(model),
			v = resolveVariant(model, spec);
		expect(spec.power_mgmt).toBe('epc');
		expect(spec.notes).toContain(wake);
		expect(resolveTierEntry('IDLE_B', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
	}
	const ten = 'ST10000NE000-example',
		twelve = 'ST12000NE0007-example';
	const older = 'ST10000NE0004-example';
	expect(describeDrive('ST10000NE000').generic).toBe(true);
});

test('MN10 bulk NAS figures are explicitly published rather than inherited from retail or MG models', () => {
	for (const suffix of ['400ES', '600S', '800S', '10TS'] as const) {
		const model = `TOSHIBA MN10ADA${suffix}`,
			spec = matchSpec(model),
			v = resolveVariant(model, spec);
		expect(spec.name).toBe('Toshiba N300/MN NAS HDD');
		expect(spec.power_mgmt).toBe('unknown');
		expect(v?.wattage?.IDLE_A).toBeGreaterThan(0);
		expect(v?.wattage?.IDLE).toBeUndefined();
		expect(resolveTierEntry('IDLE', spec).source).toBe('researched');
		expect(resolveTierEntry('STANDBY', spec).source).toBe('fallback');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	}
	for (const model of ['TOSHIBA MN10ADA400E', 'TOSHIBA MN10ADA600', 'TOSHIBA MN11ACA22T']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('14 TB and 16 TB MN11 bulk N300 drives use their catalog power figures', () => {
	for (const model of ['TOSHIBA MN11ACA14TS', 'TOSHIBA MN11ACA16TS']) {
		const spec = matchSpec(model);
		expect(spec.name).toBe('Toshiba N300/MN NAS HDD');
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveVariant(model, spec)).toMatchObject({ rpm: 7200, wattage: { ACTIVE: 6.94, IDLE_A: 3.66 } });
	}
	for (const model of ['TOSHIBA MN11ACA12TS', 'TOSHIBA MN11ACA14T', 'TOSHIBA MN11ACA16T']) {
		expect(describeDrive(model).generic).toBe(true);
	}
});

test('small NT001 Pro models include EPC at 2TB without borrowing the v6 support exception', () => {
	for (const capacity of [10000, 8000, 6000, 4000, 2000] as const) {
		const model = `ST${capacity}NT001-example`,
			spec = matchSpec(model),
			v = resolveVariant(model, spec);
		expect(spec.power_mgmt).toBe('epc');
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(spec.notes).toContain('C 4 min');
	}
	expect(matchSpec('ST2000NE0025-example').power_mgmt).toBe('unknown');
	expect(resolveVariant('ST12000NT002-example', matchSpec('ST12000NT002-example'))).toBeNull();
});

test('newer 5400 RPM IronWolf models do not inherit 5900/7200 RPM watts or turn internal idle names into EPC', () => {
	for (const model of [
		'ST8000VN002',
		'ST6000VN006',
		'ST4000VN006',
		'ST3000VN006',
		'ST2000VN003',
		'ST1000VN008',
	] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	}
});

test('Exos X12 and X14 use capacity-specific SATA figures and exclude unlisted security and SMR variants', () => {
	for (const [model, family, active] of [
		['ST12000NM0007', 'Seagate Exos X12', 7.7],
		['ST12000NM0017', 'Seagate Exos X12', undefined],
		['ST14000NM0018', 'Seagate Exos X14', 7.94],
		['ST12000NM0008', 'Seagate Exos X14', 7.64],
		['ST10000NM0478', 'Seagate Exos X14', 7.64],
	] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe(family);
		expect(spec.power_mgmt).toBe('epc');
		expect(v?.wattage?.ACTIVE).toBe(active);
		expect(v?.wattage?.SLEEP).toBeUndefined();
		expect(resolveTierEntry('IDLE_B', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
	}
	for (const model of [
		'ST14000NM0428-example',
		'ST12000NM0538-example',
		'ST12000NM0027-example',
		'ST12000NM0117',
		'ST10000NM0008-example',
	]) {
		expect(describeDrive(model).researched).toBe(false);
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('the five-disk ordinary IronWolf 10TB uses its own published EPC profile', () => {
	const full = 'ST10000VN000-example',
		spec = matchSpec(full),
		v = resolveVariant(full, spec);
	expect(spec.name).toBe('Seagate IronWolf');
	expect(spec.power_mgmt).toBe('epc');
	expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
});

test('HC570 and HC580 retain precise reduced-RPM meanings while APM makes coarse idle ambiguous', () => {
	for (const model of [
		'WUH722222ALE6L4',
		'WUH722424ALE6L1',
		'WUH722424ALE6L4',
		'WUH722422ALE6L1',
		'WUH722422ALE6L4',
	] as const)
		for (const prefix of ['', 'WDC ', 'WDC  ']) {
			const full = `${prefix}${model}`,
				spec = matchSpec(full),
				v = resolveVariant(full, spec);
			expect(spec.power_mgmt).toBe('both');
			expect(resolveTierEntry('IDLE_B', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
			expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
			expect(resolveTierEntry('STANDBY_Y', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
			expect(resolveTierEntry('STANDBY', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
			expect(resolveTierEntry('ACTIVE or IDLE', spec).source).toBe('fallback');
			expect(spec.notes).toContain('maximum 30 s');
		}
	for (const model of ['WUH722222BLE6L4', 'WUH722222ALN6L4', 'WUH722424AL5204']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
		expect(describeDrive(model).researched).toBe(false);
	}
	expect(describeDrive('WUH722222ALE6L2').generic).toBe(true);
});

test('HC590 distinguishes reduced-speed standby from stopped standby', () => {
	const model = 'WDC  WUH722626ALE6L4';
	const spec = matchSpec(model);
	expect(spec.name).toBe('Western Digital Ultrastar DC HC590');
	expect(spec.power_mgmt).toBe('both');
	expect(resolveTierEntry('STANDBY_Y', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
	expect(resolveTierEntry('STANDBY_Z', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
	expect(resolveVariant(model, spec)?.wattage).toMatchObject({ STANDBY_Y: 3.1, STANDBY_Z: 1.2 });
	expect(resolveVariant(model, spec)?.wattage?.STANDBY).toBeUndefined();
	expect(describeDrive('WUH722626AL5204').generic).toBe(true);
});

test('HC670 power applies to the documented 25TB and 26TB model strings', () => {
	for (const [model, idleB, active] of [
		['WSH722625ALE604', 3.8, 7.78],
		['WDC  WSH722626ALN6L1', 3.7, 7.73],
		['WSH722626ALE600', 3.7, 7.73],
		['WDC WSH722626ALN604', 3.7, 7.73],
	] as const) {
		const spec = matchSpec(model);
		expect(spec.name).toBe('Western Digital Ultrastar DC HC670');
		expect(resolveVariant(model, spec)?.wattage).toMatchObject({ IDLE_B: idleB, ACTIVE: active });
	}
	for (const model of ['WSH722222ALE604', 'WSH722626ALE60', 'WSH722626ALN64']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('Gold power measurements do not inherit Ultrastar capability or claim confidence for generic state mappings', () => {
	for (const model of [
		'261KRYZ',
		'241KRYZ',
		'221KRYZ',
		'181KRYZ',
		'161KRYZ',
		'121KRYZ',
		'102KRYZ',
		'8006FRYZ',
		'8005FRYZ',
		'6005FRYZ',
		'6004FRYZ',
		'4005FRYZ',
		'4004FRYZ',
		'2005FBYZ',
		'1005FBYZ',
	] as const) {
		const full = `WDC WD${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe('Western Digital Gold');
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_A', spec).source).toBe('base');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('base');
	}
	for (const model of ['WDC WD6006FRYZ-example', 'WDC WD4006FRYZ-example']) {
		expect(describeDrive(model).generic).toBe(true);
	}
	expect(resolveVariant('WDC WD201KRYZ-example', matchSpec('WDC WD201KRYZ-example'))).toBeNull();
});

test('older Gold models keep their own measurements and unverified capability', () => {
	for (const model of ['141KRYZ', '8004FRYZ', '6003FRYZ', '4003FRYZ'] as const) {
		const full = `WDC WD${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_A', spec).source).toBe('base');
	}
	for (const model of ['6002FRYZ', '8002FRYZ', '8003FRYZ', '4002FYYZ']) {
		const full = `WDC WD${model}-example`;
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('MG07, MG08-D and MG10F power tables are scoped by interface and sector format', () => {
	for (const [stem, endings] of [
		['MG07ACA14T', ['A', 'AY', 'E', 'EY']],
		['MG07ACA12T', ['A', 'AY', 'E', 'EY']],
		['MG07ACP14T', ['E']],
		['MG07ACP12T', ['E']],
		['MG08ADA800', ['A', 'AY', 'E', 'EY']],
		['MG08ADA600', ['A', 'AY', 'E', 'EY']],
		['MG08ADA400', ['A', 'AY', 'E', 'EY', 'N', 'NY']],
		['MG08ADP800', ['A', 'E']],
		['MG08ADP600', ['A', 'E']],
		['MG08ADP400', ['A', 'E', 'N']],
		['MG10AFA22T', ['E', 'EY']],
		['MG10AFA20T', ['E', 'EY']],
		['MG10AFP22T', ['E']],
		['MG10AFP20T', ['E']],
	] as const)
		for (const ending of endings) {
			const full = `TOSHIBA ${stem}${ending}`,
				spec = matchSpec(full),
				v = resolveVariant(full, spec);
			expect(spec.power_mgmt).toBe('unknown');
			expect(resolveTierEntry('IDLE', spec).source).toBe('researched');
			expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
			expect(v?.rpm).toBe(7200);
			expect(v?.wattage?.ACTIVE).toBeGreaterThan(0);
			expect(v?.wattage?.IDLE_A).toBeGreaterThan(0);
			expect(v?.wattage?.IDLE).toBeUndefined();
		}
	for (const model of ['MG07ACA14TN', 'MG08ADA800N', 'MG08ADA600N', 'MG10AFA22TA', 'MG10AFA22TAY']) {
		const full = `TOSHIBA ${model}`;
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
	for (const model of [
		'MG07ACP14TA',
		'MG08ADP800N',
		'MG08ADP400EY',
		'MG08SDA800E',
		'MG10SFA22TE',
		'MG10AFP22TEY',
		'MG10AFA18TE',
	]) {
		expect(describeDrive(`TOSHIBA ${model}`).generic).toBe(true);
	}
});

test.each(['ST6000VN0041', 'ST7000VN0002'])(
	'%s keeps agreed stopped power while conflicting workload estimates stay absent',
	model => {
		const full = `${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe('Seagate IronWolf');
		expect(spec.power_mgmt).toBe('unknown');
		expect(v?.rpm).toBe(7200);
		expect(v?.wattage).toEqual({ STANDBY: 0.6, SLEEP: 0.6 });
		expect(resolveTierEntry('IDLE', spec).source).toBe('researched');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	},
);

test('8TB IronWolf generations use separate power tables', () => {
	const original = 'ST8000VN0004-example';
	const later = 'ST8000VN004-example';
	expect(matchSpec(original).power_mgmt).toBe('epc');
	expect(resolveVariant(original, matchSpec(original))?.wattage).toMatchObject({ IDLE: 4.42, ACTIVE: 7.46 });
	expect(resolveVariant(later, matchSpec(later))?.wattage).toMatchObject({ IDLE: 7.16, ACTIVE: 10.1 });
});

test('MG04 low-power idle and MG05 maximum read power do not become typical operating estimates', () => {
	for (const capacity of ['200', '300', '400', '500', '600'])
		for (const ending of ['A', 'E']) {
			const full = `TOSHIBA MG04ACA${capacity}${ending}`,
				spec = matchSpec(full),
				v = resolveVariant(full, spec);
			expect(v?.wattage).toBeUndefined();
			expect(spec.notes).toContain('6.0 W');
			expect(resolveTierEntry('IDLE', spec).source).toBe('base');
		}
	for (const capacity of ['100', '200', '400']) {
		const full = `TOSHIBA MG04ACA${capacity}N`,
			spec = matchSpec(full);
		expect(spec.power_mgmt).toBe('unknown');
	}
	for (const ending of ['A', 'E']) {
		const full = `TOSHIBA MG05ACA800${ending}`,
			spec = matchSpec(full);
		expect(spec.notes).toContain('maximum');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
		expect(resolveVariant(full, spec)?.wattage).toEqual({ IDLE_A: 6.2 });
	}
	for (const model of ['MG04ACA100A', 'MG04ACA100E', 'MG04ACA600N', 'MG04ACA400NY']) {
		const full = `TOSHIBA ${model}`;
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('MG06 standard and EY models retain capacity-specific power without extending to AY variants', () => {
	for (const stem of ['10T', '800', '600'] as const) {
		for (const ending of ['A', 'E', 'EY']) {
			const full = `TOSHIBA MG06ACA${stem}${ending}`,
				spec = matchSpec(full);
			expect(spec.power_mgmt).toBe('unknown');
			expect(resolveTierEntry('IDLE', spec).source).toBe('researched');
			expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
			const watts = resolveVariant(full, spec)?.wattage;
			expect(watts?.IDLE_A).toBeGreaterThan(0);
			expect(watts?.IDLE).toBeUndefined();
		}
		const full = `TOSHIBA MG06ACA${stem}AY`;
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('MG10-D uses separate SATA 512e and 512n power blocks', () => {
	for (const suffix of ['10TE', '800E', '600E', '400E', '200E', '400N', '200N', '100N'] as const) {
		const full = `TOSHIBA MG10ADA${suffix}`;
		const spec = matchSpec(full);
		const v = resolveVariant(full, spec);
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE', spec).source).toBe('researched');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
		expect(v?.wattage?.IDLE_A).toBeGreaterThan(0);
		expect(v?.wattage?.IDLE).toBeUndefined();

		const sie = `${full}Y`;
		expect(resolveVariant(sie, matchSpec(sie))?.wattage).toEqual(v?.wattage);
	}
	const oneTb512e = 'TOSHIBA MG10ADA100E';
	expect(resolveVariant(oneTb512e, matchSpec(oneTb512e))?.rpm).toBe(7200);
	expect(resolveVariant(oneTb512e, matchSpec(oneTb512e))?.wattage).toBeUndefined();
	for (const suffix of ['100EY', '800N', '600N', '10TN']) {
		const full = `TOSHIBA MG10ADA${suffix}`;
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
	for (const model of ['MG10ADP800E', 'MG10SDA800E']) {
		expect(describeDrive(`TOSHIBA ${model}`).generic).toBe(true);
	}
});

test('Exos 7E10 SATA profiles keep capacity and sector-format power blocks separate', () => {
	for (const [capacity, suffixes, watts] of [
		['10000', ['002', '017', '023', '025'], [10.74, 7.82, 7.85, 6.12, 3.68, 0.83]],
		['8000', ['002', '017', '023', '025'], [9.72, 6.84, 6.99, 6.12, 3.39, 0.87]],
		['6000', ['004', '019', '025', '027'], [8.84, 5.86, 5.94, 4.49, 1.81, 0.8]],
		['4000', ['004', '022', '024'], [7.77, 5.07, 5.12, 3.84, 1.74, 0.85]],
		['2000', ['004', '017'], [7.77, 5.07, 5.12, 3.84, 1.74, 0.85]],
		['6000', ['000'], [8.84, 5.86, 5.94, 4.49, 1.81, 0.8]],
		['4000', ['000', '018'], [8.79, 5.89, 6.01, 4.58, 1.89, 0.82]],
		['2000', ['000'], [7.72, 4.94, 5.03, 3.82, 1.72, 0.81]],
	] as const)
		for (const suffix of suffixes) {
			const full = `ST${capacity}NM${suffix}B-example`,
				spec = matchSpec(full),
				v = resolveVariant(full, spec);
			const [active, idle, a, b, c, standby] = watts;
			expect(v?.wattage).toEqual({
				ACTIVE: active,
				IDLE: idle,
				IDLE_A: a,
				IDLE_B: b,
				IDLE_C: c,
				STANDBY: standby,
				STANDBY_Z: standby,
			});
			expect(spec.notes).toContain('equal-weight estimate');
			expect(spec.name).toBe('Seagate Exos 7E10');
			expect(spec.power_mgmt).toBe('epc');
			expect(resolveTierEntry('IDLE_B', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
			expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
			expect(resolveTierEntry('STANDBY_Z', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
			expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
		}
	for (const model of [
		'ST10000NM018B-example',
		'ST8000NM000B-example',
		'ST6000NM002B-example',
		'ST2000NM012B-example',
	]) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
		expect(describeDrive(model).researched).toBe(false);
	}
	for (const model of [
		'ST10000NM014B-example',
		'ST6000NM016B-example',
		'ST4000NM030B-example',
		'ST2000MN012B-example',
	]) {
		expect(describeDrive(model).generic).toBe(true);
	}
});

test('He8, He10 and He12 distinguish parked full-RPM heads from reduced-RPM idle', () => {
	for (const [stem, endings] of [
		['HUH728080', ['0', '1', '4']],
		['HUH728060', ['0', '1', '4']],
		['HUH721010', ['0', '1', '4']],
		['HUH721008', ['0', '1', '4']],
		['HUH721212', ['0', '4']],
	] as const)
		for (const format of ['E', 'N'])
			for (const ending of endings) {
				const full = `HGST ${stem}AL${format}60${ending}`,
					spec = matchSpec(full);
				expect(spec.power_mgmt).toBe('both');
				expect(resolveTierEntry('IDLE_B', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
				expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
				expect(resolveTierEntry('STANDBY_Y', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
				expect(resolveTierEntry('STANDBY_Z', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
				expect(resolveTierEntry('SLEEP', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
				expect(resolveTierEntry('STANDBY', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
				expect(resolveTierEntry('ACTIVE or IDLE', spec).source).toBe('fallback');
				expect(resolveTierEntry('IDLE', spec).source).toBe('fallback');
				expect(spec.notes).toContain('64-127 allow it after 10-73 min');
			}
});

test('helium power reference tables do not leak across capacities or confuse Idle_0 and Idle_A', () => {
	expect(resolveVariant('HGST HUH728060ALE604', matchSpec('HGST HUH728060ALE604'))?.wattage).toBeUndefined();
	for (const model of ['HGST HUH728080ALE606', 'HGST HUH721010AL5204', 'WDC WD100EMAZ-example']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
		expect(describeDrive(model).researched).toBe(false);
	}
});

test('BarraCuda Pro helium and v6 profiles keep distinct power blocks and timer defaults', () => {
	for (const [model, active] of [
		['ST12000DM0007', 7.91],
		['ST10000DM0004', 7.46],
		['ST8000DM0004', 7.46],
		['ST4000DM006', 8.52],
	] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe('Seagate BarraCuda Pro');
		expect(spec.power_mgmt).toBe('epc');
		expect(v?.wattage?.ACTIVE).toBe(active);
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
	}
	expect(matchSpec('ST4000DM006-example').notes).toContain('not enabled by default');
	expect(matchSpec('ST12000DM0007-example').notes).toContain('C 4 min and Z 15 min');
});

test('BarraCuda Pro numeric rows and reused generation names do not establish undocumented EPC support', () => {
	const two = 'ST2000DM009-example',
		twoSpec = matchSpec(two);
	expect(twoSpec.power_mgmt).toBe('unknown');
	expect(resolveVariant(two, twoSpec)?.wattage?.ACTIVE).toBe(7.21);
	expect(resolveTierEntry('IDLE_C', twoSpec).source).toBe('base');
	for (const model of ['ST8000DM005-example', 'ST6000DM004-example']) {
		const spec = matchSpec(model),
			v = resolveVariant(model, spec);
		expect(v?.wattage).toBeUndefined();
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
		expect(resolveTierEntry('STANDBY', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
	}
	for (const model of ['ST8000DM009-example', 'ST6000DM007-example', 'ST4000DM009-example', 'ST2000DM013-example']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('older Red Plus models use their own columns and the documented physical RPM', () => {
	for (const model of [
		'WD140EFGX',
		'WD140EFFX',
		'WD120EFAX',
		'WD101EFAX',
		'WD80EFBX',
		'WD80EFAX',
		'WD40EFZX',
		'WD30EFZX',
		'WD20EFZX',
		'WD30EFPX',
		'WD10EFRX',
	] as const) {
		const full = `WDC ${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe('Western Digital Red Plus');
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	}
	const older = 'WDC WD100EFAX-example';
	expect(resolveVariant(older, matchSpec(older))).toMatchObject({ wattage: { ACTIVE: 5.7, IDLE: 2.8 } });
	expect(resolveVariant(older, matchSpec(older))?.rpm).toBeUndefined();
	for (const model of ['WDC WD140EFBX-example', 'WDC WD80EFPZ-example', 'prefix WDC WD140EFFX-example']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('current FFBX Red Pro models expose documented speed while wattage remains unknown', () => {
	for (const capacity of ['4', '6', '8']) {
		const model = `WDC WD${capacity}006FFBX-example`;
		const spec = matchSpec(model);
		expect(spec.name).toBe('Western Digital Red Pro');
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveVariant(model, spec)).toMatchObject({ rpm: 7200, source: 'datasheet' });
		expect(resolveVariant(model, spec)?.wattage).toBeUndefined();
	}
	const other = 'WDC WD5006FFBX-example';
	expect(describeDrive(other).researched).toBe(false);
});

test('older Red Pro revisions keep original power columns and distinguish physical RPM from class', () => {
	for (const model of [
		'WD6001FFWX',
		'WD5001FFWX',
		'WD4001FFSX',
		'WD3001FFSX',
		'WD2001FFSX',
		'WD6002FFWX',
		'WD4002FFWX',
		'WD101KFBX',
	] as const) {
		const full = `WDC ${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe('Western Digital Red Pro');
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_B', spec).source).toBe('fallback');
	}
	const ambiguous = 'WDC WD8001FFWX-example',
		spec = matchSpec(ambiguous);
	expect(resolveVariant(ambiguous, spec)).toBeNull();
	expect(describeDrive(ambiguous).researched).toBe(false);
	expect(spec.notes).toContain('conflicting power blocks');
	expect(resolveTierEntry('IDLE', spec).source).toBe('base');
	for (const model of ['WD8003FFBX', 'WD102KFBX', 'WD6003FFBX'] as const) {
		const full = `WDC ${model}-example`;
	}
});

test.each([
	['HGST HUS726T6TALE6L0', 7, 5.9, 5.9, 4.7, 3.6, 0.6],
	['HGST HUS726T4TALE6L0', 6.1, 4.9, 4.9, 3.9, 3, 0.6],
	['HGST HUS726T4TALA6L0', 6.6, 5.2, 5.2, 4.2, 3.2, 0.6],
	['HGST HUS726T2TALA6L4', 6.6, 5.2, 5.2, 4.2, 3.2, 0.6],
	['HGST HUS726T2TALA6L0', 6.6, 5.2, 5.2, 4.2, 3.2, 0.6],
	['HGST HUS728T8TALN6L4', 8.8, 7.4, 7.4, 6.1, 4.5, 0.6],
	['WDC WUH721414ALE6L1', 6, 5.4, 5.5, 3.5, 3, 1.1],
	['WDC  WUH721414ALE6L1', 6, 5.4, 5.5, 3.5, 3, 1.1],
] as const)('%s distinguishes reduced speed from stopped standby', (model, active, idle, a, b, reduced, stopped) => {
	const spec = matchSpec(model);
	for (const state of ['IDLE_C', 'STANDBY_Y'])
		expect(resolveTierEntry(state, spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
	for (const state of ['STANDBY', 'STANDBY_Z'])
		expect(resolveTierEntry(state, spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
	expect(resolveTierEntry('IDLE', spec).source).toBe('fallback');
	expect(resolveVariant(model, spec)?.wattage).toEqual({
		ACTIVE: active,
		IDLE: idle,
		IDLE_A: a,
		IDLE_B: b,
		IDLE_C: reduced,
		STANDBY_Y: reduced,
		STANDBY: stopped,
		STANDBY_Z: stopped,
		SLEEP: stopped,
	});
});

test('HC310 reference watts separate capacity and sector design without trusting coarse idle', () => {
	for (const suffix of ['6TALE', '4TALE', '4TALA'] as const) {
		for (const security of ['1', '4']) {
			const model = `HGST HUS726T${suffix}6L${security}`,
				spec = matchSpec(model);
			expect(resolveTierEntry('IDLE', spec).source).toBe('fallback');
			expect(resolveTierEntry('STANDBY_Y', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		}
	}
	for (const model of [
		'HGST HUS726T6TALA6L4',
		'HGST HUS726T2TALA6L1',
		'HGST HUS726T2TALE6L0',
		'HGST HUS726T4TALE6L0extra',
	]) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('HC550 reference watts apply only to documented SATA cover models', () => {
	for (const prefix of ['', 'WDC ', 'WDC  ']) {
		for (const capacity of ['14', '16', '18']) {
			for (const security of ['1', '4']) {
				const model = `${prefix}WUH7218${capacity}ALE6L${security}`,
					spec = matchSpec(model);
				expect(resolveVariant(model, spec)?.wattage?.IDLE).toBe(5.6);
				expect(resolveTierEntry('ACTIVE', spec).source).toBe('fallback');
				expect(resolveTierEntry('STANDBY_Y', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
			}
		}
	}
	for (const model of ['WUH721818ALE6L0', 'WUH721818ALE6L6', 'WUH721818ALN6L4', 'WUH721818AL5204']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('Dell Exos X18 ISE parts keep their exact matches and unverified power data', () => {
	const dell = describeDrive('ST12000NM002J-2TY133');
	expect(dell.name).toBe('Seagate Exos X18');
	expect(dell.variant?.rpm).toBe(7200);
	expect(dell.variant?.wattage).toBeUndefined();
	expect(dell.power_mgmt).toBe('unknown');
	expect(describeDrive('ST12000NM002J-2TX133').researched).toBe(false);
});

test('HPE drive models resolve separately from multi-vendor option numbers', () => {
	for (const model of ['MB8000GFECR', 'MB008000GWBYL']) {
		const profile = describeDrive(model);
		expect(profile.name).toBe('HPE SATA HDD');
		expect(profile.variant?.rpm).toBe(7200);
		expect(profile.variant?.wattage).toBeUndefined();
	}
	expect(describeDrive('819203-B21').generic).toBe(true);
	expect(describeDrive('MB008000GWBYLextra').generic).toBe(true);
});

test('HC320 has its own power table and precise rotating standby while coarse idle remains unverified', () => {
	const model = 'HGST HUS728T8TALE6L4',
		spec = matchSpec(model);
	expect(spec.power_mgmt).toBe('both');
	expect(resolveTierEntry('IDLE', spec).source).toBe('fallback');
	expect(resolveTierEntry('STANDBY_Y', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
	expect(spec.notes).toContain('not EPC factory timers');
	const ise = describeDrive('HGST HUS728T8TALE6L0');
	expect(ise.variant?.rpm).toBe(7200);
	expect(ise.variant?.wattage).toBeUndefined();
	for (const other of [
		'HGST HUS728T8TALE6L1',
		'HGST HUS728T8TALA6L4',
		'HGST HUS728T8TALN6L0',
		'HGST HUS728T8TAL5204',
	]) {
		expect(resolveVariant(other, matchSpec(other))).toBeNull();
	}
});

test('original Red NAS models fill exact gaps while conflicting EFZX watts remain absent', () => {
	const original = 'WDC WD50EFRX-example',
		originalSpec = matchSpec(original);
	expect(originalSpec.name).toBe('Western Digital Red Plus');
	expect(resolveVariant(original, originalSpec)?.rpm).toBeUndefined();
	expect(originalSpec.power_mgmt).toBe('unknown');
	expect(resolveTierEntry('IDLE_C', originalSpec).source).toBe('fallback');
	const conflict = 'WDC WD80EFZX-example',
		spec = matchSpec(conflict);
	expect(resolveVariant(conflict, spec)?.wattage).toBeUndefined();
	expect(spec.notes).toContain('conflicting manufacturer power tables');
	for (const model of ['WDC WD80EZZX-example', 'WDC WD120EMFZ-example']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('HC555 capacity tables remain scoped to documented upstream SATA models', () => {
	for (const capacity of ['20', '18', '16', '14', '12'] as const) {
		for (const pin of ['0', 'L']) {
			for (const security of ['0', '4']) {
				for (const prefix of ['', 'WDC ', 'WDC  ']) {
					const model = `${prefix}WUH7220${capacity}CLE6${pin}${security}`,
						spec = matchSpec(model),
						v = resolveVariant(model, spec);
					expect(spec.name).toBe('Western Digital Ultrastar DC HC555');
					expect(spec.power_mgmt).toBe('both');
					expect(resolveTierEntry('IDLE', spec).source).toBe('fallback');
					expect(resolveTierEntry('STANDBY_Y', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
					expect(resolveTierEntry('STANDBY_Z', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
				}
			}
		}
	}
	for (const model of [
		'WUH722010CLE6L4',
		'WUH722020CLE6L1',
		'WUH722020CLE601',
		'WUH722020CLN6L4',
		'WUH722020CL5204',
		'WUH722020CLE6L4extra',
	]) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('HC330 and HC530 power tables preserve Idle_0 versus Idle_A and coarse-reading warnings', () => {
	for (const model of ['WUS721010ALE6L1', 'WDC  WUS721010ALE6L4']) {
		const spec = matchSpec(model);
		expect(resolveTierEntry('ACTIVE', spec).source).toBe('fallback');
	}
	for (const prefix of ['WDC ', 'WDC  ']) {
		const model = `${prefix}WUH721414ALE6L4`,
			spec = matchSpec(model);
		expect(resolveTierEntry('IDLE', spec).source).toBe('fallback');
	}
	for (const model of ['WDC WUS721010ALE6L4', 'WUS721010ALE604', 'WDC WUH721414ALE6L0']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('Enterprise Capacity v4 and v6 standard tables stay separate from encrypted-model power', () => {
	for (const [models, active] of [
		[['ST6000NM0004', 'ST6000NM0024', 'ST6000NM0124', 'ST5000NM0084', 'ST5000NM0124'], 10.05],
		[['ST4000NM0004', 'ST4000NM0024', 'ST4000NM0124'], 7.83],
		[['ST2000NM0004', 'ST2000NM0024'], 6.39],
		[['ST8000NM0006', 'ST8000NM0016', 'ST10000NM0006', 'ST10000NM0016'], 7.46],
	] as const) {
		for (const model of models) {
			const spec = matchSpec(`${model}-example`),
				v = resolveVariant(`${model}-example`, spec);
			expect(spec.name).toBe('Seagate Enterprise Capacity 3.5 HDD');
			expect(spec.power_mgmt).toBe('epc');
			expect(v?.wattage?.ACTIVE).toBe(active);
			expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
			expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
			expect(spec.notes).toContain(model.endsWith('4') ? 'A 2 min, B 4 min, C 10 min' : 'A 1 s, B 2 min, C 4 min');
		}
	}
	for (const model of [
		'ST6000NM0044',
		'ST6000NM0064',
		'ST6000NM0084',
		'ST4000NM0044',
		'ST4000NM0064',
		'ST2000NM0044',
		'ST2000NM0064',
		'ST8000NM0046',
		'ST8000NM0056',
		'ST10000NM0046',
		'ST10000NM0056',
	]) {
		const spec = matchSpec(`${model}-example`),
			v = resolveVariant(`${model}-example`, spec);
		expect(spec.power_mgmt).toBe('epc');
		expect(v?.wattage).toBeUndefined();
		expect(spec.notes).toContain('extra controller power');
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
	}
	for (const model of [
		'ST6000NM0094-example',
		'ST6000NM0034-example',
		'ST8000NM0004-example',
		'ST10000NM0026-example',
		'ST4000NM0124extra-example',
		'ST4000NM0124',
	]) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('Exos SED and FIPS variants retain researched states without borrowing standard-model watts', () => {
	for (const model of [
		'ST18000NM001J',
		'ST16000NM001J',
		'ST14000NM001J',
		'ST12000NM001J',
		'ST10000NM020G',
		'ST20000NM000D',
		'ST18000NM004D',
		'ST24000NM001H',
		'ST20000NM001H',
		'ST16000NM001H',
		'ST12000NM001H',
		'ST16000NM003G',
		'ST14000NM003G',
		'ST12000NM003G',
		'ST10000NM003G',
		'ST8000NM004A',
		'ST8000NM008A',
		'ST6000NM025A',
		'ST4000NM010A',
		'ST4000NM012A',
		'ST2000NM010A',
		'ST14000NM0258',
		'ST12000NM0248',
		'ST10000NM0568',
		'ST10000NM006B',
		'ST10000NM019B',
		'ST10000NM021B',
		'ST8000NM006B',
		'ST8000NM019B',
		'ST8000NM021B',
		'ST6000NM008B',
		'ST6000NM021B',
		'ST6000NM023B',
		'ST4000NM010B',
		'ST4000NM026B',
		'ST4000NM028B',
		'ST2000NM010B',
		'ST2000NM019B',
		'ST4000NM006B',
		'ST4000NM012B',
		'ST2000NM006B',
	]) {
		const full = `${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.power_mgmt).toBe('epc');
		expect(v?.wattage).toBeUndefined();
		expect(spec.notes).toContain('encryption adds controller power');
		expect(resolveTierEntry('IDLE_B', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Z', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
	}
	for (const [model, active] of [
		['ST18000NM000J', 8.02],
		['ST16000NM000J', 7.87],
		['ST14000NM000J', 7.7],
		['ST12000NM000J', 7.23],
		['ST10000NM018G', 6.87],
		['ST20000NM007D', 8],
		['ST18000NM003D', 8],
		['ST16000NM001G', 7.8],
		['ST14000NM001G', 7.8],
		['ST12000NM001G', 7.31],
		['ST10000NM001G', 7.35],
		['ST8000NM000A', 10.52],
		['ST8000NM012A', 10.52],
		['ST6000NM021A', 9.49],
		['ST6000NM027A', 9.49],
		['ST4000NM002A', 8.31],
		['ST2000NM001A', 7.43],
	] as const) {
		const full = `${model}-example`;
		const spec = matchSpec(full);
		expect(resolveVariant(full, spec)?.wattage?.ACTIVE).toBe(active);
		expect(spec.notes).toContain('equal-weight mean');
	}
	expect(resolveVariant('ST6000NM023A-example', matchSpec('ST6000NM023A-example'))?.wattage).toBeUndefined();
});

test('Exos M keeps its inconsistent normal-idle total absent and scopes the shared ISE table', () => {
	for (const model of ['ST24000NM001K', 'ST28000NM003K', 'ST30000NM004K', 'ST32000NM004K']) {
		const full = `${model}-3XX133`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe('Seagate Exos M');
		expect(spec.power_mgmt).toBe('epc');
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
		expect(spec.notes).toContain('C 10 min');
	}
	for (const full of [
		'ST32000NM003K-3XX133',
		'ST36000NM003K-3XX133',
		'ST30000NM004K-example',
		'ST30000NM004K-3XX133extra',
	]) {
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('Constellation ES.3 uses its documented EPC generation without deriving watts from rail currents', () => {
	for (const capacity of ['1', '2', '3', '4']) {
		for (const security of ['3', '5']) {
			const full = `ST${capacity}000NM00${security}3-example`,
				spec = matchSpec(full),
				v = resolveVariant(full, spec);
			expect(spec.name).toBe('Seagate Constellation ES.3');
			expect(spec.power_mgmt).toBe('epc');
			expect(v?.wattage).toBeUndefined();
			expect(spec.notes).toContain('A 2 min, B 4 min, C 10 min');
			expect(resolveTierEntry('IDLE_B', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
			expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
			expect(resolveTierEntry('STANDBY_Z', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
			expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
		}
	}
	for (const full of [
		'ST4000NM0073-example',
		'ST4000NM0023-example',
		'ST4000NM0033',
		'MB4000GCWCV',
		'ST4000NM0033extra-example',
	]) {
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('7K6000 uses format-specific tables and retains rotating Y with unverified coarse idle', () => {
	for (const [capacities, formats] of [
		[
			['60', '50', '40'],
			['E', 'N'],
		],
		[['20'], ['E', 'N']],
		[['40'], ['A']],
		[['20'], ['A']],
	] as const) {
		for (const capacity of capacities) {
			for (const format of formats) {
				for (const security of ['0', '1', '4']) {
					const full = `HGST HUS7260${capacity}AL${format}61${security}`,
						spec = matchSpec(full),
						v = resolveVariant(full, spec);
					expect(spec.name).toBe('HGST Ultrastar 7K6000');
					expect(spec.power_mgmt).toBe('both');
					expect(resolveTierEntry('IDLE', spec).source).toBe('fallback');
					expect(resolveTierEntry('STANDBY_Y', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
					expect(resolveTierEntry('STANDBY_Z', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
				}
			}
		}
	}
	for (const full of [
		'HGST HUS726060ALA610',
		'HGST HUS726040ALA616',
		'HGST HUS726040ALE612',
		'HGST HUS726040AL4210',
		'HUS726040ALE610',
		'HGST HUS726040ALE610extra',
	]) {
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('Enterprise Capacity v5 uses corrected standard watts without borrowing them for SED or PowerBalance', () => {
	for (const model of ['ST8000NM0045', 'ST8000NM0055', 'ST6000NM0055', 'ST6000NM0065']) {
		const full = `${model}-example`,
			spec = matchSpec(full);
		expect(spec.power_mgmt).toBe('epc');
		expect(spec.notes).toContain('A 1 s, B 2 min, C 4 min');
		expect(resolveVariant(full, spec)?.wattage?.ACTIVE).toBe(9.8);
	}
	for (const model of [
		'ST8000NM0105',
		'ST8000NM0115',
		'ST8000NM0145',
		'ST8000NM0155',
		'ST6000NM0155',
		'ST6000NM0165',
		'ST8000NM0165',
	]) {
		const full = `${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.power_mgmt).toBe('epc');
		expect(v?.wattage).toBeUndefined();
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
	}
	for (const full of ['ST8000NM0065-example', 'ST6000NM0075-example', 'ST8000NM0045extra-example', 'ST8000NM0045']) {
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('He6 data-sheet idle means Idle_A without inheriting later helium-drive capabilities', () => {
	for (const security of ['0', '1']) {
		const full = `HGST HUS726060ALA64${security}`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe('HGST Ultrastar He6');
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_C', spec).source).not.toBe('researched');
	}
	for (const full of ['HGST HUS726060ALS640', 'HGST HUS726060ALA644', 'HUS726060ALA640', 'HGST HUS726060ALA640extra']) {
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('MG03 maximum power and unnamed low-power idle stay separate from MD04 typical operating power', () => {
	for (const capacity of ['1', '2', '3', '4']) {
		const full = `TOSHIBA MG03ACA${capacity}00`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(v?.wattage).toBeUndefined();
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_C', spec).source).not.toBe('researched');
		expect(resolveVariant(`${full}Y`, matchSpec(`${full}Y`))).toBeNull();
	}
	for (const model of [
		'MD04ACA200',
		'MD04ACA200N',
		'MD04ACA300',
		'MD04ACA300N',
		'MD04ACA400',
		'MD04ACA400N',
		'MD04ACA500',
		'MD04ACA600',
	]) {
		const full = `TOSHIBA ${model}`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_C', spec).source).not.toBe('researched');
	}
	for (const full of [
		'TOSHIBA MD04ACA50D',
		'TOSHIBA MD04ACA500N',
		'TOSHIBA MD04ACA600N',
		'TOSHIBA MG03ACA500',
		'TOSHIBA MD04ACA400extra',
	]) {
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('air-filled Enterprise Capacity v5 keeps capacity-specific standard watts and its own EPC defaults', () => {
	for (const [models, active] of [
		[['ST6000NM0115', 'ST6000NM0125'], 8.59],
		[['ST4000NM0085', 'ST4000NM0115'], 8.52],
		[['ST2000NM0105', 'ST2000NM0125'], 7.2],
	] as const) {
		for (const model of models) {
			const full = `${model}-example`,
				spec = matchSpec(full),
				v = resolveVariant(full, spec);
			expect(spec.name).toBe('Seagate Enterprise Capacity 3.5 HDD');
			expect(spec.power_mgmt).toBe('epc');
			expect(v?.wattage?.ACTIVE).toBe(active);
			expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
			expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
			expect(spec.notes).toContain('A 100 ms, B 2 min, C 4 min');
		}
	}
	for (const model of [
		'ST6000NM0185',
		'ST6000NM0265',
		'ST4000NM0055',
		'ST4000NM0225',
		'ST4000NM0245',
		'ST6000NM0215',
	]) {
		const full = `${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.power_mgmt).toBe('epc');
		expect(v?.wattage).toBeUndefined();
		expect(resolveTierEntry('STANDBY_Z', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
	}
	for (const full of [
		'ST6000NM0175-example',
		'ST6000NM0275-example',
		'ST2000NM0075-example',
		'ST4000NM0185-example',
		'ST4000NM0115extra-example',
		'ST4000NM0115',
	]) {
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('native-512 Enterprise Capacity v5.1 and Exos 7E2 keep their power and C timer separate from v5', () => {
	for (const model of ['ST1000NM0008', 'ST2000NM0008']) {
		const full = `${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe('Seagate Enterprise Capacity 3.5 HDD');
		expect(spec.power_mgmt).toBe('epc');
		expect(spec.notes).toContain('A 100 ms, B 2 min, C 10 min');
		expect(spec.notes).toContain('17 seconds maximum');
		expect(v?.wattage?.ACTIVE).toBe(7.21);
		expect(resolveTierEntry('IDLE_B', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
	}
	for (const model of ['ST1000NM0055', 'ST2000NM0055']) {
		expect(resolveVariant(model, matchSpec(model))?.wattage?.ACTIVE).toBe(7.2);
	}
	for (const full of [
		'ST1000NM0018-example',
		'ST2000NM0018-example',
		'ST3000NM0008-example',
		'ST1000NM0008extra-example',
		'ST1000NM0008',
	]) {
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('Archive generations and Exos 5E8 keep unnamed idle, upper bounds and EPC capability distinct', () => {
	for (const [model, power] of [
		['ST8000AS0003', 'epc'],
		['ST8000AS0002', 'epc'],
		['ST6000AS0002', 'epc'],
		['ST5000AS0011', 'unknown'],
	] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.power_mgmt).toBe(power);
		expect(v?.rpm).toBeUndefined();
		if (power === 'epc') {
			expect(spec.notes).toContain('C timer is undefined');
			expect(spec.notes).toContain('Z timer is disabled');
			expect(resolveTierEntry('IDLE_B', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
			expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
			expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
		} else {
			expect(resolveTierEntry('IDLE_C', spec).source).not.toBe('researched');
		}
	}
	for (const full of [
		'ST8000AS0012-example',
		'ST6000AS0012-example',
		'ST5000AS0111-example',
		'ST6000AS0003-example',
		'ST8000AS0003extra-example',
		'ST8000AS0003',
	]) {
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('WD Re and Se use exact model tables without promoting unknown power management or same-capacity aliases', () => {
	for (const [family, models] of [
		['Re', ['WD4000FYYZ', 'WD3000FYYZ']],
		['Re', ['WD2000FYYZ']],
		['Re', ['WD2004FBYZ', 'WD1004FBYZ']],
		['Se', ['WD6001F9YZ', 'WD5001F9YZ']],
		['Se', ['WD4000F9YZ', 'WD3000F9YZ']],
		['Se', ['WD2000F9YZ']],
		['Se', ['WD1002F9YZ']],
	] as const) {
		for (const model of models) {
			const full = `WDC ${model}-example`,
				spec = matchSpec(full),
				v = resolveVariant(full, spec);
			expect(spec.name).toBe(`Western Digital ${family}`);
			expect(spec.power_mgmt).toBe('unknown');
			expect(resolveTierEntry('IDLE_C', spec).source).not.toBe('researched');
			expect(resolveTierEntry('STANDBY_Z', spec).source).not.toBe('researched');
		}
	}
	for (const full of [
		'WDC WD4000FDYZ-example',
		'WDC WD2000FYYX-example',
		'WDC WD4002FYYZ-example',
		'WDC WD1003FBYZ-example',
		'WDC WD6001FYYZ-example',
		'WD4000FYYZ-example',
		'WDC WD4000FYYZextra-example',
		'WDC WD4000FYYZ',
	]) {
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('HA210 keeps rotating Y, its recovery-current distinction and its own native-512 power block', () => {
	for (const prefix of ['HGST', 'Hitachi']) {
		for (const capacity of ['1', '2']) {
			const model = `${prefix} HUS722T${capacity}TALA604`,
				spec = matchSpec(model),
				v = resolveVariant(model, spec);
			expect(spec.name).toBe('Hitachi/HGST Ultrastar 7K2');
			expect(spec.power_mgmt).toBe('both');
			expect(resolveTierEntry('IDLE', spec).source).toBe('fallback');
			expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
			expect(resolveTierEntry('STANDBY_Y', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
			expect(resolveTierEntry('IDLE_C', spec).note).toContain('maximum user-mode power');
			expect(resolveTierEntry('STANDBY_Y', spec).note).toContain('full spin-up power');
		}
	}
	for (const model of [
		'HGST HUS722T2TALA601',
		'HGST HUS722T3TALA604',
		'HUS722T2TALA604',
		'HGST HUS722T2TALA604extra',
	]) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('MegaScale has full-speed Idle_C, reduced-speed Y and unsupported Idle_A across its documented generations', () => {
	for (const code of ['ALE640', 'BLE640', 'BLE641']) {
		const model = `HGST HMS5C4040${code}`,
			spec = matchSpec(model),
			v = resolveVariant(model, spec);
		expect(spec.name).toBe('HGST MegaScale 4000');
		expect(spec.power_mgmt).toBe('both');
		expect(resolveTierEntry('IDLE_A', spec).source).toBe('fallback');
		expect(resolveTierEntry('IDLE', spec).source).toBe('fallback');
		expect(resolveTierEntry('STANDBY', spec).source).toBe('fallback');
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Y', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Z', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
		expect(spec.notes).toContain('4920 RPM');
	}
	for (const model of [
		'HGST HMS5C4040ALE641',
		'HGST HMS5C4040BLE644',
		'HMS5C4040BLE640',
		'HGST HMS5C4040BLE640extra',
	]) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('Constellation CS and Terascale share family recognition but retain distinct RPM and catalog watts', () => {
	for (const models of [
		['ST3000NC002', 'ST3000NC000', 'ST2000NC001', 'ST2000NC000', 'ST1000NC001', 'ST1000NC000'],
		['ST4000NC001', 'ST4000NC000'],
	] as const) {
		for (const model of models) {
			for (const suffix of ['', '-example']) {
				const full = model + suffix,
					spec = matchSpec(full),
					v = resolveVariant(full, spec);
				expect(spec.name).toBe('Seagate Constellation CS');
				expect(spec.power_mgmt).toBe('epc');
				expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
				expect(resolveTierEntry('STANDBY_Z', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
				expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
				expect(spec.notes).toContain('A 2 min, B 4 min, C 10 min');
			}
		}
	}
	for (const model of [
		'ST3000NC001-example',
		'ST2000NC002-example',
		'ST4000NC002-example',
		'ST3000NC002extra',
		'ST3000NC002-',
	]) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('Desktop HDD.15 preserves researched basic states without choosing between conflicting hardware power blocks', () => {
	const model = 'ST4000DM000-example',
		spec = matchSpec(model),
		v = resolveVariant(model, spec);
	expect(spec.name).toBe('Seagate Desktop HDD.15');
	expect(spec.power_mgmt).toBe('unknown');
	expect(v).not.toBeNull();
	expect(v?.rpm).toBeUndefined();
	expect(v?.wattage).toBeUndefined();
	expect(spec.notes).toContain('APM is unsupported');
	expect(spec.notes).toContain('5.6/4.0/0.5/0.5');
	expect(spec.notes).toContain('5.5/3.2/0.25/0.25');
	expect(resolveTierEntry('IDLE', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
	expect(resolveTierEntry('STANDBY', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
	expect(resolveTierEntry('SLEEP', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
	expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	for (const full of ['ST4000DM001-example', 'ST6000DM002-example', 'ST4000DM000extra-example', 'ST4000DM000']) {
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('Exos recertified models retain verified RPM when catalog Idle_A figures disagree', () => {
	for (const model of [
		'ST16000NM002C',
		'ST20000NM002C',
		'ST22000NM000C',
		'ST24000NM000C',
		'ST26000NM000C',
		'ST28000NM000C',
	]) {
		const full = `${model}-3XX103`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe('Seagate Exos Recertified (HAMR)');
		expect(spec.power_mgmt).toBe('unknown');
		expect(v).toMatchObject({ rpm: 7200, source: 'datasheet' });
		expect(v?.wattage).toBeUndefined();
		expect(spec.notes).toContain('maximum random-read');
		expect(resolveTierEntry('IDLE_A', spec).source).not.toBe('researched');
		expect(resolveTierEntry('IDLE_C', spec).source).not.toBe('researched');
	}
	expect(describeDrive('ST24000NM000C-3WD103').power_mgmt).toBe('epc');
	expect(describeDrive('ST24000NM000C-3WD103').variant?.wattage).toBeUndefined();
	for (const full of [
		'ST16000NM000C-3XX103',
		'ST20000NM000C-3XX103',
		'ST28000NM002C-3XX103',
		'ST20000NM004C-3XX103',
		'ST16000NM002C-example',
		'ST16000NM002C-XXX103',
		'ST16000NM002C-3XX103extra',
		'ST16000NM002C',
	]) {
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('manufacturer-listed OEM Ultrastar codes gain RPM without borrowing legacy-pin power tables or state meanings', () => {
	for (const [family, codes] of [
		['HC550', ['WUH721816ALE601', 'WUH721816ALE604', 'WUH721818ALE601', 'WUH721818ALE604']],
		['HC560', ['WUH722020BLE601', 'WUH722020BLE604']],
		['HC570', ['WUH722222ALE604']],
		['HC580', ['WUH722424ALE604']],
	] as const) {
		for (const code of codes) {
			for (const prefix of ['', 'WDC ', 'WDC  ']) {
				const model = prefix + code,
					spec = matchSpec(model),
					v = resolveVariant(model, spec);
				expect(spec.name).toBe(`Western Digital Ultrastar DC ${family}`);
				expect(spec.power_mgmt).toBe('unknown');
				expect(v?.rpm).toBe(7200);
				expect(v?.wattage).toBeUndefined();
				expect(spec.notes).toContain('Power Disable');
				expect(resolveTierEntry('IDLE_C', spec).source).not.toBe('researched');
				expect(resolveTierEntry('STANDBY_Y', spec).source).not.toBe('researched');
			}
		}
	}
	for (const model of ['WDC WUH721414ALE604', 'WDC  WUH721414ALE604', 'HGST HUH721212ALE601', 'HGST HUH721212ALN601']) {
		const spec = matchSpec(model),
			v = resolveVariant(model, spec);
		expect(v?.wattage).toBeUndefined();
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_C', spec).source).not.toBe('researched');
	}
	for (const model of [
		'WUH721816ALE600',
		'WUH721816ALE601extra',
		'WUH722020ALE604',
		'WUH722222ALE601',
		'WUH721414ALE604',
		'WDC WUH721414ALE601',
		'WUH722422ALE604',
		'HUH721212ALE601',
	]) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('catalog-only HC560-A idle remains Idle_A while OEM normal-idle measurements retain their own rows', () => {
	for (const model of ['WUH722020ALE6L1', 'WUH722020ALE6L4']) {
		const v = resolveVariant(model, matchSpec(model));
		expect(v?.wattage?.IDLE).toBeUndefined();
	}
	for (const model of [
		'WUH722020BLE6L4',
		'WUH722222ALE6L4',
		'WUH722424ALE6L4',
		'WUH722422ALE6L4',
		'WUH721818ALE6L4',
	] as const) {
		expect(resolveTierEntry('IDLE', matchSpec(model)).source).toBe('fallback');
	}
});
