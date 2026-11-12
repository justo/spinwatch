import { expect, test } from 'bun:test';
import { describeDrive, matchSpec, resolveTierEntry, resolveVariant } from './index';

test.each(['ST16000DM001', 'ST20000DM001', 'ST24000DM001'])(
	'%s consumer BarraCuda keeps rotating idle distinct from stopped standby and sleep',
	code => {
		const model = `${code}-3YX103`;
		const spec = matchSpec(model);
		expect(spec.name).toBe('Seagate BarraCuda 3.5 (CMR+HAMR)');
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveVariant(model, spec)?.rpm).toBe(7200);
		expect(resolveVariant(model, spec)?.wattage).toEqual({ ACTIVE: 8.958, STANDBY: 1.22, SLEEP: 1.22 });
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

test('4TB CMR BarraCuda has documented power modes without a guessed RPM or generic idle wattage', () => {
	const model = 'ST4000DM005-example';
	const spec = matchSpec(model);
	expect(spec.name).toBe('Seagate BarraCuda 3.5 (CMR)');
	expect(resolveVariant(model, spec)?.rpm).toBeUndefined();
	expect(resolveVariant(model, spec)?.wattage).toEqual({ ACTIVE: 5, STANDBY: 0.25, SLEEP: 0.25 });
	expect(resolveTierEntry('IDLE', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
	expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
});

test('small SMR BarraCudas gain explicit physical RPM without treating low-power idle as generic idle or reduced RPM', () => {
	for (const code of ['ST8000DM004', 'ST6000DM003', 'ST4000DM004', 'ST3000DM007', 'ST2000DM005']) {
		const model = `${code}-example`;
		const spec = matchSpec(model);
		expect(resolveVariant(model, spec)?.rpm).toBe(5400);
		expect(resolveVariant(model, spec)?.wattage?.IDLE).toBeUndefined();
		expect(resolveTierEntry('IDLE', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	}
});

test('older desktop BarraCuda SED power is not copied from standard models or arithmetically adjusted', () => {
	const sed = 'ST3000DM009-example';
	const spec = matchSpec(sed);
	expect(resolveVariant(sed, spec)?.rpm).toBe(7200);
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

test.each([
	['WD6001FZWX', 10.6, 7.6, 1.6],
	['WD5001FZWX', 10.6, 7.6, 1.6],
	['WD4004FZWX', 9.1, 5.8, 1],
	['WD3003FZEX', 9.5, 8.1, 1.3],
] as const)(
	'%s older Black desktop has its own watts without inheriting a newer generation profile',
	(code, active, idle, stopped) => {
		const model = `WDC ${code}-example`;
		const spec = matchSpec(model);
		expect(spec.name).toBe('Western Digital Black');
		expect(resolveVariant(model, spec)?.wattage).toEqual({
			ACTIVE: active,
			IDLE: idle,
			STANDBY: stopped,
			SLEEP: stopped,
		});
		expect(resolveVariant(model, spec)?.rpm).toBeUndefined();
		expect(spec.states).toBeUndefined();
	},
);

test.each([
	['HDWR51J', 7.48, 4.14, 0.42],
	['HDWR31G', 6.91, 4.03, 0.44],
	['HDWR31E', 6.91, 4.03, undefined],
	['HDWR21E', 6.77, 4.54, 0.62],
	['HDWR21C', 6.77, 4.54, 0.62],
	['HDWR11A', 9.48, 7.22, 0.67],
	['HDWR480', 8.41, 5.61, 0.41],
	['HDWR180', 9.48, 7.22, 0.67],
	['HDWR460', 7.72, 4.93, 0.43],
	['HDWR440', 6.81, 4, 0.46],
] as const)(
	'%s X300 keeps active idle and standby separate without assigning coarse-state confidence',
	(code, active, idleA, standby) => {
		for (const model of [`TOSHIBA ${code}`, `TOSHIBA ${code}UZSVA`]) {
			const spec = matchSpec(model);
			const value = resolveVariant(model, spec);
			expect(spec.name).toBe('Toshiba X300');
			expect(value?.rpm).toBe(7200);
			expect(value?.wattage?.ACTIVE).toBe(active);
			expect(value?.wattage?.IDLE_A).toBe(idleA);
			expect(value?.wattage?.STANDBY).toBe(standby);
			expect(value?.wattage?.IDLE).toBeUndefined();
			expect(value?.wattage?.SLEEP).toBeUndefined();
			expect(spec.states).toBeUndefined();
		}
	},
);

test.each(['HDWE150', 'HDWE160', 'HDWF180'])(
	'%s older X300 US desktop codes and documented retail aliases share their own power table',
	code => {
		for (const suffix of ['', 'XZSTA', 'EZSTA']) {
			const model = `TOSHIBA ${code}${suffix}`;
			const spec = matchSpec(model);
			expect(spec.name).toBe('Toshiba X300');
			expect(resolveVariant(model, spec)?.rpm).toBe(7200);
			expect(resolveVariant(model, spec)?.wattage).toEqual({ ACTIVE: 11.3 });
			expect(spec.states).toBeUndefined();
		}
	},
);

test('older 4TB X300 does not substitute low-power or active-idle measurements for generic IDLE', () => {
	const model = 'TOSHIBA HDWE140';
	const spec = matchSpec(model);
	expect(resolveVariant(model, spec)?.rpm).toBe(7200);
	expect(resolveVariant(model, spec)?.wattage).toEqual({ ACTIVE: 11.3 });
	expect(spec.states).toBeUndefined();
});

test.each([
	['DT02ABA600', 5400, 4.46, 0.21],
	['DT02ABA400', 5400, 4.11, 0.21],
	['DT02ABA200', 5400, 4.14, 0.31],
	['DT02ACA200', 7200, 5.21, 0.32],
] as const)(
	'%s consumer/OEM DT02 desktop model uses its own generation and capacity table',
	(code, rpm, active, standby) => {
		const model = `TOSHIBA ${code}`;
		const spec = matchSpec(model);
		expect(spec.name).toBe('Toshiba 3.5" DT02 series Desktop HDD');
		expect(resolveVariant(model, spec)?.rpm).toBe(rpm);
		expect(resolveVariant(model, spec)?.wattage).toEqual({ ACTIVE: active, STANDBY: standby });
		expect(spec.states).toBeUndefined();
	},
);

test('500GB P300 speed is documented for the base code and US/bulk part numbers without borrowing larger-model watts', () => {
	for (const suffix of ['', 'UZSVA', 'XZSTA']) {
		const model = `TOSHIBA HDWD105${suffix}`;
		const spec = matchSpec(model);
		expect(spec.name).toBe('Toshiba P300 (CMR)');
		expect(resolveVariant(model, spec)?.rpm).toBe(7200);
		expect(resolveVariant(model, spec)?.wattage).toBeUndefined();
	}
});

test('consumer desktop tables exclude unlisted OEM, surveillance and newer-model aliases', () => {
	for (const model of [
		'TOSHIBA DT02ABA600V',
		'TOSHIBA DT02ACA200V',
		'TOSHIBA DT02ACA400',
		'TOSHIBA HDWR51G',
		'TOSHIBA HDWR160',
		'TOSHIBA HDWE160UZSVA',
		'TOSHIBA HDWE160extra',
		'WDC WD6002FZWX-example',
	])
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
});

test.each([
	['WD80EAZZ', 5640, 6.2, 4.1, 0.4],
	['WD60EZAX', 5400, 4.7, 3.1, 0.3],
	['WD40EZAX', 5400, 4.7, 3.1, 0.3],
	['WD30EZAX', 5400, 4.7, 3.1, 0.3],
	['WD60EZAZ', 5400, 4.8, 3.1, 0.6],
	['WD40EZAZ', 5400, 4.8, 3.1, 0.6],
	['WD30EZAZ', 5400, 4.8, 3.1, 0.6],
	['WD20EARZ', 5400, 4, 2.4, 0.3],
	['WD10EARZ', 5400, 4, 2.4, 0.3],
	['WD20EZBX', 7200, 5.6, 3.7, 0.4],
	['WD20EZAZ', 5400, 4.1, 2.3, 0.6],
	['WD10EZRZ', 5400, 3.3, 2.5, 0.4],
	['WD5000AZRZ', 5400, 3.3, 2.5, 0.4],
	['WD10EZEX', 7200, 6.8, 6.1, 1.2],
	['WD60EZRZ', undefined, 5.3, 3.4, 0.4],
	['WD50EZRZ', undefined, 5.3, 3.4, 0.4],
	['WD30EZRZ', undefined, 4.1, 3, 0.4],
	['WD20EZRZ', undefined, 4.1, 3, 0.4],
] as const)(
	'%s desktop Blue keeps its own model table without claiming advanced-state research',
	(code, rpm, active, idle, stopped) => {
		const model = `WDC ${code}-example`;
		const spec = matchSpec(model);
		expect(spec.name).toMatch(/^Western Digital Blue \((CMR|SMR)\)$/);
		expect(resolveVariant(model, spec)?.rpm).toBe(rpm);
		expect(resolveVariant(model, spec)?.wattage).toEqual({
			ACTIVE: active,
			IDLE: idle,
			STANDBY: stopped,
			SLEEP: stopped,
		});
		expect(spec.power_mgmt).toBe('unknown');
		expect(spec.states).toBeUndefined();
	},
);

test.each([
	['WD101FZBX', 8.4, 4.6, 0.5],
	['WD8002FZBX', 6.9, 6.5, 0.3],
	['WD6004FZBX', 6.9, 6.5, 0.3],
	['WD8001FZBX', 8.2, 4.6, 0.45],
	['WD8002FZWX', 8.7, 7.9, 0.29],
	['WD6004FZWX', 8.7, 7.9, 0.29],
	['WD6003FZBX', 9.1, 7.1, 1],
	['WD4006FZBX', 5.8, 5.4, 0.3],
	['WD4005FZBX', 9.1, 5.8, 1],
	['WD2003FZEX', 9.5, 8.1, 1.3],
	['WD1003FZEX', 6.8, 6.1, 0.8],
	['WD5003AZEX', 6.8, 6.1, 0.8],
] as const)(
	'%s desktop Black does not borrow neighbouring generation or model-code watts',
	(code, active, idle, stopped) => {
		const model = `WDC ${code}-example`;
		const spec = matchSpec(model);
		expect(spec.name).toBe(code === 'WD5003AZEX' ? 'Western Digital Caviar Black' : 'Western Digital Black');
		expect(resolveVariant(model, spec)?.rpm).toBe(7200);
		expect(resolveVariant(model, spec)?.wattage).toEqual({
			ACTIVE: active,
			IDLE: idle,
			STANDBY: stopped,
			SLEEP: stopped,
		});
		expect(spec.power_mgmt).toBe('unknown');
		expect(spec.states).toBeUndefined();
	},
);

test('newer Black model has RPM only; desktop tables exclude laptops, white-labels and unlisted models', () => {
	const model = 'WDC WD102FZBX-example';
	const spec = matchSpec(model);
	expect(spec.name).toBe('Western Digital Black');
	expect(resolveVariant(model, spec)?.rpm).toBe(7200);
	expect(resolveVariant(model, spec)?.wattage).toBeUndefined();
	for (const other of [
		'WDC WD10SPZX-example',
		'WDC WD10SPSX-example',
		'WDC WD5000LPLX-example',
		'WDC WD80EMAZ-example',
		'WDC WD120EAGZ-example',
		'WDC WD100EAGZ-example',
		'WDC WD80EAAZ-example',
		'WDC WD80EAZZ',
		'prefix WDC WD80EAZZ-example',
	]) {
		expect(resolveVariant(other, matchSpec(other))).toBeNull();
	}
	// An earlier upstream legacy pattern captures this modern Blue model first.
	expect(matchSpec('WDC WD80EAAZ-example').name).toBe('Western Digital Caviar WDxxxAA');
});

test('Blue catalog revisions with conflicting watts retain RPM without selecting an arbitrary power table', () => {
	const model = 'WDC WD5000AZLX-example';
	const spec = matchSpec(model);
	expect(spec.name).toBe('Western Digital Blue (CMR)');
	expect(resolveVariant(model, spec)?.rpm).toBe(7200);
	expect(resolveVariant(model, spec)?.wattage).toBeUndefined();
	expect(spec.states).toBeUndefined();
});

test('4TB Blue catalog revisions retain agreeing stopped-state watts without selecting conflicting active/idle estimates', () => {
	const model = 'WDC WD40EZRZ-example';
	const spec = matchSpec(model);
	expect(spec.name).toBe('Western Digital Blue (CMR)');
	expect(resolveVariant(model, spec)?.rpm).toBeUndefined();
	expect(resolveVariant(model, spec)?.wattage).toEqual({ STANDBY: 0.4, SLEEP: 0.4 });
	expect(spec.states).toBeUndefined();
});

test.each([
	['HDWD130', 'CMR', 7200, 7.3, 5.2, 1],
	['HDWD120', 'CMR', 7200, 6.7, 4.4, 1],
	['HDWD110', 'CMR', 7200, 6.4, 3.7, 1],
	['HDWD260', 'SMR', 5400, 4.46, 2.68, 0.21],
	['HDWD240', 'SMR', 5400, 4.11, 2.32, 0.21],
	['HDWD220', 'SMR', 5400, 4.14, 2.11, 0.31],
] as const)(
	'%s P300 keeps active-idle separate from generic idle and unpublished sleep power',
	(code, kind, rpm, active, idleA, standby) => {
		for (const model of [`TOSHIBA ${code}`, `TOSHIBA ${code}UZSVA`]) {
			const spec = matchSpec(model);
			expect(spec.name).toBe(`Toshiba P300 (${kind})`);
			expect(resolveVariant(model, spec)?.rpm).toBe(rpm);
			expect(resolveVariant(model, spec)?.wattage).toEqual({ ACTIVE: active, IDLE_A: idleA, STANDBY: standby });
			expect(spec.power_mgmt).toBe('unknown');
			expect(spec.states).toBeUndefined();
		}
	},
);

test('P300 research does not widen the upstream matcher or claim undocumented packaging/model equivalence', () => {
	for (const model of ['TOSHIBA HDWD320UZSVA', 'TOSHIBA HDWD260extra', 'TOSHIBA HDWD260UZSVC']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test.each([
	['ST8000DX001', 6.84, 6.99, 6.12, 3.39, 0.87],
	['ST4000DX005', 5.07, 5.12, 3.84, 1.74, 0.85],
] as const)(
	'%s FireCuda HDD uses detailed EPC measurements without inheriting SSHD data',
	(code, idle, a, b, c, standby) => {
		const model = `${code}-example`;
		const spec = matchSpec(model);
		expect(spec.name).toBe('Seagate FireCuda 3.5');
		expect(spec.power_mgmt).toBe('epc');
		expect(resolveVariant(model, spec)?.rpm).toBe(7200);
		expect(resolveVariant(model, spec)?.wattage).toEqual({
			IDLE: idle,
			IDLE_A: a,
			IDLE_B: b,
			IDLE_C: c,
			STANDBY: standby,
			STANDBY_Z: standby,
		});
		for (const state of ['IDLE_A', 'IDLE_B'])
			expect(resolveTierEntry(state, spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Z', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
		for (const state of ['ACTIVE', 'IDLE', 'STANDBY', 'STANDBY_Y', 'SLEEP'])
			expect(resolveTierEntry(state, spec).source).toBe('fallback');
	},
);

test.each([
	['ST2000DX002', 6.7, 0.75],
	['ST1000DX002', 5.9, 0.63],
] as const)(
	'%s FireCuda SSHD has its own physical modes without assuming unconditional idle watts or EPC',
	(code, active, stopped) => {
		const model = `${code}-example`;
		const spec = matchSpec(model);
		expect(spec.name).toBe('Seagate FireCuda 3.5 SSHD');
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveVariant(model, spec)?.rpm).toBe(7200);
		expect(resolveVariant(model, spec)?.wattage).toEqual({ ACTIVE: active, STANDBY: stopped, SLEEP: stopped });
		expect(resolveTierEntry('IDLE', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		for (const state of ['STANDBY', 'SLEEP'])
			expect(resolveTierEntry(state, spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	},
);

test('7200 RPM SMR BarraCuda does not equate internal low-power idle with EPC IDLE_C or generic idle watts', () => {
	const model = 'ST2000DM008-example';
	const spec = matchSpec(model);
	expect(spec.name).toBe('Seagate BarraCuda 3.5 (SMR)');
	expect(spec.power_mgmt).toBe('unknown');
	expect(resolveVariant(model, spec)?.rpm).toBe(7200);
	expect(resolveVariant(model, spec)?.wattage).toEqual({ ACTIVE: 5.1, STANDBY: 0.3, SLEEP: 0.3 });
	expect(resolveTierEntry('IDLE', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
	expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	for (const other of [
		'ST1000DM014-example',
		'ST4000DX001-example',
		'ST8000DX005-example',
		'ST2000LX001-example',
		'ST2000DM008',
	]) {
		expect(resolveVariant(other, matchSpec(other))).toBeNull();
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

test('MG09 published idle wattage does not claim an undocumented spindle speed or sleep wattage', () => {
	for (const [model, a, b, c, z] of [
		['MG09ACA18TE', 4.16, 3.01, 2.54, 0.43],
		['MG09ACA14TE', 3.77, 2.81, 2.39, 0.41],
		['MG09ACA12TE', 3.3, 2.6, 2.23, 0.41],
	] as const) {
		const full = `TOSHIBA ${model}`;
		const spec = matchSpec(full);
		const variant = resolveVariant(full, spec);
		expect(variant?.wattage).toMatchObject({ IDLE_A: a, IDLE_B: b, IDLE_C: c, STANDBY: z });
		expect(variant?.wattage?.SLEEP).toBeUndefined();
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
		expect(resolveTierEntry('STANDBY', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
	}
});

test('MG08 uses the SATA idle row and does not inherit unestablished mode capabilities', () => {
	const model = 'TOSHIBA MG08ACA16TEY';
	const spec = matchSpec(model);
	expect(resolveVariant(model, spec)?.wattage).toEqual({ IDLE: 4, IDLE_A: 4 });
	expect(spec.power_mgmt).toBe('unknown');
	expect(resolveTierEntry('IDLE_A', spec).source).toBe('fallback');
	expect(resolveVariant('TOSHIBA MG08SCA16TE', matchSpec('TOSHIBA MG08SCA16TE'))).toBeNull();
});

test('Deskstar generations use exact model suffixes and their own idle values', () => {
	for (const [model, watts] of [
		['HDN724040ALE640', 6.9],
		['HDN726040ALE614', 7.3],
		['HDN726060ALE614', 7.3],
		['HDN728080ALE604', 5.1],
	] as const) {
		const full = `HGST ${model}`;
		const v = resolveVariant(full, matchSpec(full));
		expect(v?.wattage?.IDLE).toBe(watts);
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
	expect(resolveVariant('ST8000VN004-example', spec)?.wattage).toMatchObject({ IDLE: 7.16, IDLE_A: 7.2, IDLE_B: 6.02 });
	expect(matchSpec('ST8000VN0022-example').power_mgmt).toBe('unknown');
	expect(describeDrive('ST6000VN001-example').power_mgmt).toBe('unknown');
});

test('per-model IronWolf figures do not leak through shared capacity tables', () => {
	for (const [model, rpm, idle] of [
		['ST3000VN007', 5900, 4.8],
		['ST4000VN008', 5900, 3.95],
		['ST6000VN0033', 7200, 7.2],
		['ST8000VN0022', 7200, 7.6],
	] as const) {
		const full = `${model}-example`;
		const variant = resolveVariant(full, matchSpec(full));
		expect(variant?.rpm).toBe(rpm);
		expect(variant?.wattage?.IDLE).toBe(idle);
	}
	const catalogOnly = describeDrive('ST6000VN001-example');
	expect(catalogOnly.variant?.rpm).toBe(5400);
	expect(catalogOnly.variant?.wattage?.IDLE).toBe(3.4);
	expect(catalogOnly.variant?.wattage?.STANDBY).toBe(0.25);
	expect(catalogOnly.states.find(s => s.state === 'IDLE_C')?.source).toBe('fallback');
});

test('regular IronWolf EPC generations keep their own power tables', () => {
	for (const [model, idle, b, z] of [
		['ST16000VN001', 5.24, 3.46, 1.28],
		['ST14000VN0008', 5.07, 3.24, 1.17],
		['ST12000VN0008', 5.07, 3.24, 1.17],
		['ST10000VN0008', 5.07, 3.24, 1.17],
		['ST12000VN0007', 4.83, 3.1, 0.84],
		['ST10000VN0004', 4.83, 3.1, 0.84],
	] as const) {
		const full = `${model}-example`;
		const spec = matchSpec(full);
		expect(spec.power_mgmt).toBe('epc');
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveVariant(full, spec)?.wattage).toMatchObject({ IDLE: idle, IDLE_B: b, STANDBY: z });
		expect(resolveVariant(full, spec)?.wattage?.SLEEP).toBeUndefined();
	}
});

test('X22 SATA and documented SkyHawk AI models do not lend power data to their neighbours', () => {
	for (const [model, idle, c, z] of [
		['ST22000NM001E', 5.74, 2.83, 0.93],
		['ST20000NM004E', 5.74, 2.83, 0.93],
		['ST14000VE0008', 5.07, 2.52, 1.17],
	] as const) {
		const full = `${model}-example`;
		const spec = matchSpec(full);
		expect(spec.power_mgmt).toBe('epc');
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
		expect(resolveVariant(full, spec)?.wattage).toMatchObject({ IDLE: idle, IDLE_C: c, STANDBY: z });
		expect(resolveVariant(full, spec)?.wattage?.SLEEP).toBeUndefined();
	}
	for (const model of [
		'ST22000NM000E',
		'ST22000NM004E',
		'ST20000NM001E',
		'ST16000NM001E',
		'ST8000VE001',
		'ST10000VE0004',
	]) {
		expect(describeDrive(`${model}-example`).researched).toBe(false);
		expect(resolveVariant(`${model}-example`, matchSpec(`${model}-example`))).toBeNull();
	}
});

test('SkyHawk AI keeps contradictory standby estimates absent and explicit sleep watts model-specific', () => {
	for (const model of ['ST10000VE0008-example', 'ST12000VE0008-example']) {
		const spec = matchSpec(model);
		expect(spec.power_mgmt).toBe('epc');
		expect(resolveTierEntry('STANDBY_Z', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
		expect(resolveVariant(model, spec)?.wattage).toEqual({ IDLE: 5.07, IDLE_A: 4.88, IDLE_B: 3.24, IDLE_C: 2.52 });
	}
	const model = 'ST16000VE000-example';
	const spec = matchSpec(model);
	expect(spec.power_mgmt).toBe('epc');
	expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
	expect(resolveVariant(model, spec)?.wattage).toEqual({
		IDLE: 5.07,
		ACTIVE: 6.71,
		STANDBY: 1.05,
		STANDBY_Z: 1.05,
		SLEEP: 1.05,
	});
});

test('X24 capacity tables retain safe values without copying inconsistent totals or expanding upstream scope', () => {
	for (const [model, idle, c] of [
		['ST24000NM002H', 6.22, 2.91],
		['ST20000NM002H', 6.22, 2.91],
		['ST16000NM002H', 5.57, 2.82],
		['ST12000NM002H', 5.4, 2.88],
	] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full);
		expect(spec.power_mgmt).toBe('epc');
		expect(resolveVariant(full, spec)?.wattage).toMatchObject({ IDLE: idle, IDLE_C: c });
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
	}
	const watts = (model: string) => resolveVariant(model, matchSpec(model))?.wattage;
	expect(watts('ST12000NM002H-example')?.IDLE_A).toBeUndefined();
	expect(watts('ST12000NM002H-example')?.STANDBY).toBe(1.18);
	expect(watts('ST16000NM002H-example')?.STANDBY).toBeUndefined();
	expect(watts('ST24000NM002H-example')?.STANDBY).toBe(1.09);
	expect(describeDrive('ST10000NM021H-example').generic).toBe(true);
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
	for (const [model, idle, c, z] of [
		['ST8000NE001', 7.06, 3.53, 0.86],
		['ST6000NE000', 7.06, 3.53, 0.86],
		['ST4000NE001', 5.43, 1.89, 0.98],
		['ST2000NE001', 4.48, 1.76, 1.01],
	] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full);
		expect(spec.power_mgmt).toBe('epc');
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
		expect(resolveVariant(full, spec)?.wattage).toMatchObject({ IDLE: idle, IDLE_C: c, STANDBY: z });
		expect(resolveVariant(full, spec)?.wattage?.SLEEP).toBeUndefined();
	}
});

test('MN NAS models get exact numeric data without inheriting enterprise EPC claims', () => {
	for (const [model, idle] of [
		['MN04ACA400', 5.2],
		['MN06ACA600', 5.59],
		['MN06ACA800', 6.33],
		['MN06ACA10T', 7.15],
		['MN07ACA12T', 4.28],
		['MN07ACA14T', 4.54],
		['MN08ACA14T', 4.03],
		['MN08ACA16T', 4.03],
	] as const) {
		const full = `TOSHIBA ${model}`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(v?.rpm).toBe(7200);
		expect(v?.wattage?.IDLE).toBe(idle);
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
	expect(resolveVariant('ST8000NE0001-example', epc)?.wattage).toMatchObject({
		IDLE: 8.63,
		IDLE_C: 4.08,
		STANDBY: 0.71,
	});
	for (const [model, idle] of [
		['ST5000VN0001', 7.2],
		['ST6000VN0011', 7.2],
		['ST4000VN0011', 5.9],
		['ST3000VN0001', 5.9],
		['ST2000VN0011', 3.7],
	] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full);
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveVariant(full, spec)?.wattage?.IDLE).toBe(idle);
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	}
	const ambiguous = describeDrive('ST6000VN0001-example');
	expect(ambiguous.power_mgmt).toBe('unknown');
	expect(ambiguous.variant?.wattage).toBeUndefined();
	expect(ambiguous.variant?.rpm).toBe(7200);
	expect(describeDrive('ST8000NE0011-example').researched).toBe(false);
});

test('v6 IronWolf Pro does not infer feature support from the 2TB numeric idle table', () => {
	for (const [model, idle, c, z] of [
		['ST8000NE0021', 8.63, 4.08, 0.71],
		['ST4000NE0025', 5.45, 3.13, 0.63],
	] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full);
		expect(spec.power_mgmt).toBe('epc');
		expect(spec.notes).toContain('not enabled by default');
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveVariant(full, spec)?.wattage).toMatchObject({ IDLE: idle, IDLE_C: c, STANDBY: z });
	}
	const model = 'ST2000NE0025-example',
		spec = matchSpec(model);
	expect(spec.power_mgmt).toBe('unknown');
	expect(resolveVariant(model, spec)?.wattage?.IDLE_C).toBe(2.64);
	expect(resolveTierEntry('IDLE_C', spec).source).toBe('base');
	expect(describeDrive('ST6000NE0021-example').generic).toBe(true);
	expect(describeDrive('ST2000NE0035-example').generic).toBe(true);
});

test('helium IronWolf Pro suffixes keep their own power blocks', () => {
	for (const [model, idle, b, c, z] of [
		['ST10000NE0004', 4.42, 2.98, 2.34, 0.8],
		['ST8000NE0004', 4.42, 2.98, 2.34, 0.8],
		['ST18000NE000', 5.24, 3.46, 2.7, 1.28],
		['ST16000NE000', 5.07, 3.25, 2.35, 1.05],
		['ST14000NE0008', 5.07, 3.25, 2.35, 1.05],
		['ST12000NE0008', 5.07, 3.25, 2.35, 1.05],
		['ST10000NE0008', 5.07, 3.24, 2.52, 1.17],
	] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full);
		expect(spec.power_mgmt).toBe('epc');
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveVariant(full, spec)?.wattage).toMatchObject({ IDLE: idle, IDLE_B: b, IDLE_C: c, STANDBY: z });
		expect(resolveVariant(full, spec)?.wattage?.SLEEP).toBeUndefined();
	}
	expect(resolveVariant('ST10000NE000-example', matchSpec('ST10000NE000-example'))?.wattage?.IDLE).toBe(7.76);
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
	expect(resolveVariant(full, spec)?.wattage).toMatchObject({ IDLE: 6.19, IDLE_B: 4.03, IDLE_C: 3, STANDBY: 1.16 });
	expect(describeDrive('ST24000NT001-example').researched).toBe(false);
});

test('Synology Plus NAS drives do not inherit IronWolf EPC or replacement-model data', () => {
	for (const [model, rpm, idle] of [
		['HAT3300-2T', 5400, 2.8],
		['HAT3300-4T', 5400, 3.96],
		['HAT3300-6T', 5400, 3.4],
		['HAT3300-12T', 7200, 5.07],
	] as const) {
		const full = `Synology ${model}`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe('Seagate IronWolf');
		expect(spec.power_mgmt).toBe('unknown');
		expect(v?.rpm).toBe(rpm);
		expect(v?.wattage?.IDLE).toBe(idle);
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
		expect(resolveVariant(full, spec)?.wattage).toMatchObject({ IDLE: 6.64, IDLE_B: 4.08, IDLE_C: 3.1, STANDBY: 1.2 });
	}
	expect(describeDrive('ST32000NT000-XXX104').researched).toBe(false);
	expect(describeDrive('ST24000NT031-example').researched).toBe(false);
});

test('20/22TB NT values stay capacity-specific without borrowing the shared 24TB measurement block', () => {
	for (const [model, idle, active] of [
		['ST20000NT001', 5.7, 7.7],
		['ST22000NT001', 6, 7.9],
	] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full);
		expect(resolveVariant(full, spec)?.wattage).toEqual({
			IDLE: idle,
			ACTIVE: active,
			STANDBY: 1.2,
			STANDBY_Z: 1.2,
			SLEEP: 1.2,
		});
		expect(spec.notes).toContain(model === 'ST20000NT001' ? 'C 10 min' : 'C: 4 min');
	}
});

test('the later 6TB Pro suffix has its own EPC block while the catalog-only 8TB keeps default confidence', () => {
	const six = 'ST6000NE0023-example',
		spec = matchSpec(six);
	expect(spec.power_mgmt).toBe('epc');
	expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
	expect(resolveVariant(six, spec)?.wattage).toMatchObject({ IDLE: 7.52, IDLE_C: 4.49 });
	expect(resolveVariant(six, spec)?.wattage?.STANDBY).toBeUndefined();
	expect(describeDrive('ST6000NE0021-example').generic).toBe(true);
	const eight = 'ST8000NE0008-example',
		eightSpec = matchSpec(eight);
	expect(eightSpec.power_mgmt).toBe('unknown');
	expect(resolveVariant(eight, eightSpec)?.wattage).toEqual({ IDLE: 4.4, ACTIVE: 7.4, STANDBY: 0.8, SLEEP: 0.8 });
	expect(resolveTierEntry('IDLE_C', eightSpec).source).toBe('base');
});

test('N300 detailed standby rows stay separate from sleep, OEM aliases and neighbouring generations', () => {
	for (const [model, idle, standby] of [
		['HDWG62C', 4.35, 0.61],
		['HDWG62A', 4.41, 0.66],
		['HDWG71A', 5.74, 0.58],
		['HDWG780', 5.74, 0.58],
		['HDWG480', 5.61, 0.41],
		['HDWN180', 6.2, 1],
		['HDWG760', 4.92, 0.57],
		['HDWN160', 6.7, 1],
		['HDWG740', 4.14, 0.57],
		['HDWG440', 4.04, 0.46],
	] as const) {
		const full = `TOSHIBA ${model}`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(v?.wattage).toMatchObject({ IDLE: idle, IDLE_A: idle, STANDBY: standby });
		expect(v?.wattage?.SLEEP).toBeUndefined();
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_A', spec).source).toBe('fallback');
	}
	expect(resolveVariant('TOSHIBA HDWG740UZSVC', matchSpec('TOSHIBA HDWG740UZSVC'))?.wattage?.STANDBY).toBe(0.57);
	expect(resolveVariant('TOSHIBA HDWG740UZSVA', matchSpec('TOSHIBA HDWG740UZSVA'))).toBeNull();
	expect(describeDrive('TOSHIBA HDWG51A').generic).toBe(true);
	expect(resolveVariant('TOSHIBA MN08ACA16T', matchSpec('TOSHIBA MN08ACA16T'))?.wattage?.STANDBY).toBeUndefined();
});

test('HC560 generation B distinguishes full and reduced RPM without trusting coarse idle reports', () => {
	for (const model of ['WUH722020BLE6L1', 'WDC WUH722020BLE6L4', 'WDC  WUH722020BLE6L4']) {
		const spec = matchSpec(model);
		expect(spec.name).toBe('Western Digital Ultrastar DC HC560');
		expect(spec.power_mgmt).toBe('both');
		expect(resolveVariant(model, spec)?.wattage).toEqual({
			IDLE: 5.8,
			IDLE_A: 5.8,
			IDLE_B: 3.8,
			IDLE_C: 3.3,
			STANDBY_Y: 3.3,
			STANDBY_Z: 1.3,
			STANDBY: 1.3,
			SLEEP: 1.3,
			ACTIVE: 6.9,
		});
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
	expect(resolveVariant(earlier, spec)?.wattage).toEqual({ IDLE_A: 6.1, ACTIVE: 7 });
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
	for (const [model, idle, standby, wake] of [
		['ST10000NE000-example', 7.76, 0.96, '23 seconds typical'],
		['ST12000NE0007-example', 5.12, 1.05, '20 seconds typical'],
	] as const) {
		const spec = matchSpec(model),
			v = resolveVariant(model, spec);
		expect(spec.power_mgmt).toBe('epc');
		expect(v?.wattage).toMatchObject({ IDLE: idle, STANDBY: standby, STANDBY_Z: standby });
		expect(spec.notes).toContain(wake);
		expect(resolveTierEntry('IDLE_B', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
	}
	const ten = 'ST10000NE000-example',
		twelve = 'ST12000NE0007-example';
	expect(resolveVariant(ten, matchSpec(ten))?.wattage).toEqual({
		IDLE: 7.76,
		ACTIVE: 10.09,
		STANDBY: 0.96,
		STANDBY_Z: 0.96,
		SLEEP: 0.96,
	});
	expect(resolveVariant(twelve, matchSpec(twelve))?.wattage).toEqual({
		IDLE: 5.12,
		IDLE_A: 5.11,
		IDLE_B: 3.4,
		IDLE_C: 2.63,
		STANDBY: 1.05,
		STANDBY_Z: 1.05,
	});
	const older = 'ST10000NE0004-example';
	expect(resolveVariant(older, matchSpec(older))?.wattage?.IDLE).toBe(4.42);
	expect(describeDrive('ST10000NE000').generic).toBe(true);
});

test('MN10 bulk NAS figures are explicitly published rather than inherited from retail or MG models', () => {
	for (const [suffix, idle, active] of [
		['400ES', 4.14, 7.43],
		['600S', 4.92, 8.19],
		['800S', 5.74, 9.07],
		['10TS', 5.74, 9.07],
	] as const) {
		const model = `TOSHIBA MN10ADA${suffix}`,
			spec = matchSpec(model),
			v = resolveVariant(model, spec);
		expect(spec.name).toBe('Toshiba N300/MN NAS HDD');
		expect(spec.power_mgmt).toBe('unknown');
		expect(v?.rpm).toBe(7200);
		expect(v?.wattage).toEqual({ IDLE: idle, ACTIVE: active });
		expect(resolveTierEntry('IDLE', spec).source).toBe('researched');
		expect(resolveTierEntry('STANDBY', spec).source).toBe('fallback');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	}
	for (const model of ['TOSHIBA MN10ADA400E', 'TOSHIBA MN10ADA600', 'TOSHIBA MN11ACA22TS']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('small NT001 Pro models include EPC at 2TB without borrowing the v6 support exception', () => {
	for (const [capacity, idle, active] of [
		[10000, 7.8, 10.1],
		[8000, 7.8, 10.1],
		[6000, 7.1, 9.3],
		[4000, 5.5, 8.7],
		[2000, undefined, 6.7],
	] as const) {
		const model = `ST${capacity}NT001-example`,
			spec = matchSpec(model),
			v = resolveVariant(model, spec);
		expect(spec.power_mgmt).toBe('epc');
		expect(v?.wattage?.IDLE).toBe(idle);
		expect(v?.wattage).toMatchObject({ ACTIVE: active, STANDBY: 1, STANDBY_Z: 1, SLEEP: 1 });
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(spec.notes).toContain('C 4 min');
	}
	expect(matchSpec('ST2000NE0025-example').power_mgmt).toBe('unknown');
	expect(resolveVariant('ST12000NT002-example', matchSpec('ST12000NT002-example'))).toBeNull();
});

test('newer 5400 RPM IronWolf models do not inherit 5900/7200 RPM watts or turn internal idle names into EPC', () => {
	for (const [model, idle, active] of [
		['ST8000VN002', 4, 5.3],
		['ST6000VN006', 4, 5.3],
		['ST4000VN006', 3.2, 3.7],
		['ST3000VN006', 3.2, 3.7],
		['ST2000VN003', 2.8, 3.1],
		['ST1000VN008', 2.8, 3.1],
	] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(v?.rpm).toBe(5400);
		expect(v?.wattage).toEqual({ IDLE: idle, ACTIVE: active, STANDBY: 0.25, SLEEP: 0.25 });
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	}
	expect(resolveVariant('ST8000VN0022-example', matchSpec('ST8000VN0022-example'))?.rpm).toBe(7200);
	expect(resolveVariant('ST6000VN001-example', matchSpec('ST6000VN001-example'))?.wattage?.IDLE).toBe(3.4);
	expect(resolveVariant('ST4000VN008-example', matchSpec('ST4000VN008-example'))?.rpm).toBe(5900);
});

test('Exos X12 and X14 use capacity-specific SATA figures and exclude unlisted security and SMR variants', () => {
	for (const [model, family, idle, c, z] of [
		['ST12000NM0007', 'Seagate Exos X12', 5.06, 2.43, 0.86],
		['ST12000NM0017', 'Seagate Exos X12', 5.06, 2.43, 0.86],
		['ST14000NM0018', 'Seagate Exos X14', 5, 2.54, 1.19],
		['ST12000NM0008', 'Seagate Exos X14', 4.91, 2.5, 1.11],
		['ST10000NM0478', 'Seagate Exos X14', 4.87, 2.57, 1.18],
	] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe(family);
		expect(spec.power_mgmt).toBe('epc');
		expect(v?.wattage).toMatchObject({ IDLE: idle, IDLE_C: c, STANDBY: z });
		expect(v?.wattage?.ACTIVE).toBeUndefined();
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
	expect(v?.wattage).toEqual({ IDLE: 7.76, ACTIVE: 10.09, STANDBY: 0.96, STANDBY_Z: 0.96, SLEEP: 0.96 });
	expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
	expect(resolveVariant('ST10000VN0004-example', matchSpec('ST10000VN0004-example'))?.wattage?.IDLE).toBe(4.83);
});

test('HC570 and HC580 retain precise reduced-RPM meanings while APM makes coarse idle ambiguous', () => {
	for (const [model, idle, active, b, c, standby] of [
		['WUH722222ALE6L4', 5.7, 9.3, 3.8, 3.3, 1.3],
		['WUH722424ALE6L1', 5.5, 8.4, 3.7, 3.2, 1.2],
		['WUH722424ALE6L4', 5.5, 8.4, 3.7, 3.2, 1.2],
		['WUH722422ALE6L1', 5.5, 8.4, 3.7, 3.2, 1.2],
		['WUH722422ALE6L4', 5.5, 8.4, 3.7, 3.2, 1.2],
	] as const)
		for (const prefix of ['', 'WDC ', 'WDC  ']) {
			const full = `${prefix}${model}`,
				spec = matchSpec(full),
				v = resolveVariant(full, spec);
			expect(spec.power_mgmt).toBe('both');
			expect(v?.rpm).toBe(7200);
			expect(v?.wattage).toEqual({
				IDLE: idle,
				IDLE_A: idle,
				IDLE_B: b,
				IDLE_C: c,
				STANDBY_Y: c,
				STANDBY_Z: standby,
				STANDBY: standby,
				SLEEP: standby,
				ACTIVE: active,
			});
			expect(resolveTierEntry('IDLE_B', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
			expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
			expect(resolveTierEntry('STANDBY_Y', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
			expect(resolveTierEntry('STANDBY', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
			expect(resolveTierEntry('ACTIVE or IDLE', spec).source).toBe('fallback');
			expect(spec.notes).toContain('maximum 30 s');
		}
	for (const model of ['WUH722222BLE6L4', 'WUH722222ALN6L4', 'WUH722424ALE604', 'WUH722424AL5204']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
		expect(describeDrive(model).researched).toBe(false);
	}
	expect(describeDrive('WUH722222ALE6L1').generic).toBe(true);
});

test('Gold power measurements do not inherit Ultrastar capability or claim confidence for generic state mappings', () => {
	for (const [model, idle, active] of [
		['261KRYZ', 5.6, 6.7],
		['241KRYZ', 5.5, 6.8],
		['221KRYZ', 5.7, 7.1],
		['181KRYZ', 5.6, 6.5],
		['161KRYZ', 5.6, 6.5],
		['121KRYZ', 5, 6.9],
		['102KRYZ', 8, 9.2],
		['8005FRYZ', 6.7, 8],
		['2005FBYZ', 5.9, 8.1],
		['1005FBYZ', 5.9, 8.1],
	] as const) {
		const full = `WDC WD${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe('Western Digital Gold');
		expect(spec.power_mgmt).toBe('unknown');
		expect(v?.rpm).toBe(7200);
		expect(v?.wattage).toEqual({ IDLE: idle, IDLE_A: idle, ACTIVE: active });
		expect(resolveTierEntry('IDLE_A', spec).source).toBe('base');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('base');
	}
	for (const model of [
		'WDC WD242KRYZ-example',
		'WDC WD203KRYZ-example',
		'WDC WD6004FRYZ-example',
		'WDC WD4004FRYZ-example',
	]) {
		expect(describeDrive(model).generic).toBe(true);
	}
	expect(resolveVariant('WDC WD201KRYZ-example', matchSpec('WDC WD201KRYZ-example'))).toBeNull();
});

test('older Gold models keep their own measurements and unverified capability', () => {
	for (const [model, idle, active] of [
		['141KRYZ', 5.5, 6],
		['8004FRYZ', 7.4, 8.8],
		['6003FRYZ', 5.9, 7],
		['4003FRYZ', 5.9, 7],
	] as const) {
		const full = `WDC WD${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(v?.rpm).toBe(7200);
		expect(v?.wattage).toEqual({ IDLE: idle, IDLE_A: idle, ACTIVE: active });
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_A', spec).source).toBe('base');
	}
	for (const model of ['6002FRYZ', '8002FRYZ', '8003FRYZ', '4002FYYZ']) {
		const full = `WDC WD${model}-example`;
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('MG07, MG08-D and MG10F power tables are scoped by interface and sector format', () => {
	for (const [stem, endings, idle, active] of [
		['MG07ACA14T', ['A', 'AY', 'E', 'EY'], 4.53, 8.09],
		['MG07ACA12T', ['A', 'AY', 'E', 'EY'], 4.25, 7.83],
		['MG08ADA800', ['A', 'AY', 'E', 'EY'], 5.61, 9.29],
		['MG08ADA600', ['A', 'AY', 'E', 'EY'], 4.9, 8.5],
		['MG08ADA400', ['A', 'AY', 'E', 'EY', 'N', 'NY'], 4.07, 7.76],
		['MG10AFA22T', ['E', 'EY'], 4.35, 8.38],
	] as const)
		for (const ending of endings) {
			const full = `TOSHIBA ${stem}${ending}`,
				spec = matchSpec(full),
				v = resolveVariant(full, spec);
			expect(v?.rpm).toBe(7200);
			expect(v?.wattage).toEqual({ IDLE: idle, IDLE_A: idle, ACTIVE: active });
			expect(spec.power_mgmt).toBe('unknown');
			expect(resolveTierEntry('IDLE', spec).source).toBe('researched');
			expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
		}
	for (const model of ['MG07ACA14TN', 'MG08ADA800N', 'MG08ADA600N', 'MG10AFA22TA', 'MG10AFA22TAY']) {
		const full = `TOSHIBA ${model}`;
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
	for (const model of ['MG07ACP14TE', 'MG08ADP800E', 'MG08SDA800E', 'MG10SFA22TE', 'MG10AFP22TE', 'MG10AFA20TE']) {
		expect(describeDrive(`TOSHIBA ${model}`).generic).toBe(true);
	}
});

test('older 6TB IronWolf keeps agreed stopped power while conflicting workload estimates stay absent', () => {
	const full = 'ST6000VN0041-example',
		spec = matchSpec(full),
		v = resolveVariant(full, spec);
	expect(spec.name).toBe('Seagate IronWolf');
	expect(v?.rpm).toBe(7200);
	expect(v?.wattage).toEqual({ STANDBY: 0.6, SLEEP: 0.6 });
	expect(spec.power_mgmt).toBe('unknown');
	expect(spec.notes).toContain('disagree');
	expect(resolveTierEntry('IDLE', spec).source).toBe('researched');
	expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	expect(resolveVariant('ST6000VN0033-example', matchSpec('ST6000VN0033-example'))?.wattage?.IDLE).toBe(7.2);
	expect(describeDrive('ST7000VN0002-example').generic).toBe(true);
});

test('MG04 low-power idle and MG05 maximum read power do not become typical operating estimates', () => {
	for (const capacity of ['200', '300', '400', '500', '600'])
		for (const ending of ['A', 'E']) {
			const full = `TOSHIBA MG04ACA${capacity}${ending}`,
				spec = matchSpec(full),
				v = resolveVariant(full, spec);
			expect(v?.rpm).toBe(7200);
			expect(v?.wattage).toBeUndefined();
			expect(spec.notes).toContain('6.0 W');
			expect(resolveTierEntry('IDLE', spec).source).toBe('base');
		}
	for (const capacity of ['100', '200', '400']) {
		const full = `TOSHIBA MG04ACA${capacity}N`,
			spec = matchSpec(full);
		expect(resolveVariant(full, spec)?.wattage).toEqual({ IDLE: 7.5, ACTIVE: 11.3 });
		expect(spec.power_mgmt).toBe('unknown');
	}
	for (const ending of ['A', 'E']) {
		const full = `TOSHIBA MG05ACA800${ending}`,
			spec = matchSpec(full);
		expect(resolveVariant(full, spec)?.wattage).toEqual({ IDLE: 6.2, IDLE_A: 6.2 });
		expect(spec.notes).toContain('maximum');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	}
	for (const model of ['MG04ACA100A', 'MG04ACA100E', 'MG04ACA600N', 'MG04ACA400NY']) {
		const full = `TOSHIBA ${model}`;
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('MG06 standard and EY models retain capacity-specific power without extending to AY variants', () => {
	for (const [stem, idle, active] of [
		['10T', 7.3, 10],
		['800', 6.4, 9.1],
		['600', 5.6, 8.3],
	] as const) {
		for (const ending of ['A', 'E', 'EY']) {
			const full = `TOSHIBA MG06ACA${stem}${ending}`,
				spec = matchSpec(full);
			expect(resolveVariant(full, spec)?.wattage).toEqual({ IDLE: idle, IDLE_A: idle, ACTIVE: active });
			expect(spec.power_mgmt).toBe('unknown');
			expect(resolveTierEntry('IDLE', spec).source).toBe('researched');
			expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
		}
		const full = `TOSHIBA MG06ACA${stem}AY`;
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('MG10-D uses separate SATA 512e and 512n power blocks', () => {
	for (const [suffix, idle, active] of [
		['10TE', 5.74, 9.63],
		['800E', 4.92, 8.74],
		['600E', 4.14, 7.97],
		['400E', 3.49, 7.29],
		['200E', 2.88, 6.57],
		['400N', 4.21, 7.96],
		['200N', 3.47, 7.17],
		['100N', 2.93, 6.26],
	] as const) {
		const full = `TOSHIBA MG10ADA${suffix}`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(v?.rpm).toBe(7200);
		expect(v?.wattage).toEqual({ IDLE: idle, ACTIVE: active });
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE', spec).source).toBe('researched');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	}
	for (const suffix of ['100E', '800N', '600N', '10TN']) {
		const full = `TOSHIBA MG10ADA${suffix}`;
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
	for (const model of ['MG10ADA10TEY', 'MG10ADA400NY']) {
		const full = `TOSHIBA ${model}`;
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
		expect(describeDrive(full).researched).toBe(false);
	}
	for (const model of ['MG10ADP800E', 'MG10SDA800E']) {
		expect(describeDrive(`TOSHIBA ${model}`).generic).toBe(true);
	}
});

test('Exos 7E10 SATA profiles keep capacity and sector-format power blocks separate', () => {
	for (const [capacity, suffixes, watts] of [
		['10000', ['002', '017', '023', '025'], [7.82, 7.85, 6.12, 3.68, 0.83]],
		['8000', ['002', '017', '023', '025'], [6.84, 6.99, 6.12, 3.39, 0.87]],
		['6000', ['004', '019', '025', '027'], [5.86, 5.94, 4.49, 1.81, 0.8]],
		['4000', ['004', '022', '024'], [5.07, 5.12, 3.84, 1.74, 0.85]],
		['2000', ['004', '017'], [5.07, 5.12, 3.84, 1.74, 0.85]],
		['6000', ['000'], [5.86, 5.94, 4.49, 1.81, 0.8]],
		['4000', ['000', '018'], [5.89, 6.01, 4.58, 1.89, 0.82]],
		['2000', ['000'], [4.94, 5.03, 3.82, 1.72, 0.81]],
	] as const)
		for (const suffix of suffixes) {
			const full = `ST${capacity}NM${suffix}B-example`,
				spec = matchSpec(full),
				v = resolveVariant(full, spec);
			const [idle, a, b, c, standby] = watts;
			expect(spec.name).toBe('Seagate Exos 7E10');
			expect(spec.power_mgmt).toBe('epc');
			expect(v?.rpm).toBe(7200);
			expect(v?.wattage).toEqual({ IDLE: idle, IDLE_A: a, IDLE_B: b, IDLE_C: c, STANDBY: standby, STANDBY_Z: standby });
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
				expect(resolveVariant(full, spec)?.rpm).toBe(7200);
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
	for (const [model, idle, a, b, c, stopped, active] of [
		['HGST HUH728080ALE604', 5.3, 5.1, 3.7, 3.1, 1, 7.4],
		['HGST HUH721010ALE604', 5.2, 5, 3.5, 2.9, 0.8, 6.8],
		['HGST HUH721212ALN604', 5.2, 5, 3.3, 2.8, 0.7, 6.9],
	] as const) {
		const v = resolveVariant(model, matchSpec(model));
		expect(v?.wattage).toEqual({
			IDLE: idle,
			IDLE_A: a,
			IDLE_B: b,
			IDLE_C: c,
			STANDBY_Y: c,
			STANDBY_Z: stopped,
			STANDBY: stopped,
			SLEEP: stopped,
			ACTIVE: active,
		});
	}
	expect(resolveVariant('HGST HUH728060ALE604', matchSpec('HGST HUH728060ALE604'))?.wattage).toBeUndefined();
	expect(resolveVariant('HGST HUH721008ALE604', matchSpec('HGST HUH721008ALE604'))?.wattage).toEqual({
		IDLE_A: 5,
		ACTIVE: 6.8,
	});
	for (const model of ['HGST HUH728080ALE606', 'HGST HUH721010AL5204', 'WDC WD100EMAZ-example']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
		expect(describeDrive(model).researched).toBe(false);
	}
});

test('BarraCuda Pro helium and v6 profiles keep distinct power blocks and timer defaults', () => {
	for (const [model, idle, a, b, c, standby] of [
		['ST12000DM0007', 4.83, 4.82, 3.1, 2.36, 0.84],
		['ST10000DM0004', 4.42, 4.36, 2.98, 2.34, 0.8],
		['ST8000DM0004', 4.42, 4.36, 2.98, 2.34, 0.8],
		['ST4000DM006', 5.45, 5.7, 4.63, 3.13, 0.63],
	] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe('Seagate BarraCuda Pro');
		expect(spec.power_mgmt).toBe('epc');
		expect(v?.rpm).toBe(7200);
		expect(v?.wattage).toEqual({ IDLE: idle, IDLE_A: a, IDLE_B: b, IDLE_C: c, STANDBY: standby, STANDBY_Z: standby });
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
	expect(resolveVariant(two, twoSpec)?.wattage).toEqual({
		IDLE: 4.64,
		IDLE_A: 4.61,
		IDLE_B: 3.7,
		IDLE_C: 2.64,
		STANDBY: 0.82,
	});
	expect(resolveTierEntry('IDLE_C', twoSpec).source).toBe('base');
	for (const model of ['ST8000DM005-example', 'ST6000DM004-example']) {
		const spec = matchSpec(model),
			v = resolveVariant(model, spec);
		expect(v?.rpm).toBe(7200);
		expect(v?.wattage).toBeUndefined();
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
		expect(resolveTierEntry('STANDBY', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
	}
	for (const model of ['ST8000DM008-example', 'ST6000DM006-example', 'ST4000DM008-example', 'ST2000DM012-example']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('older Red Plus models use their own columns and the documented physical RPM', () => {
	for (const [model, rpm, active, idle, stopped] of [
		['WD140EFGX', 7200, 6.5, 3, 0.8],
		['WD140EFFX', 7200, 6.5, 3, 0.8],
		['WD120EFAX', 7200, 6.3, 2.9, 0.6],
		['WD101EFAX', 7200, 8.4, 4.6, 0.5],
		['WD80EFBX', 7200, 8.8, 5.3, 0.8],
		['WD80EFAX', 7200, 8.8, 5.3, 0.8],
		['WD40EFZX', 5400, 4.8, 3.1, 0.4],
		['WD30EFZX', 5400, 4.8, 3.1, 0.4],
		['WD20EFZX', 5400, 4.8, 3.1, 0.4],
		['WD30EFPX', 5400, 4.7, 3.1, 0.3],
		['WD10EFRX', 5400, 3.3, 2.3, 0.4],
		['WD10JFCX', 5400, 1.4, 0.6, 0.2],
	] as const) {
		const full = `WDC ${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe('Western Digital Red Plus');
		expect(v?.rpm).toBe(rpm);
		expect(v?.wattage).toEqual({ ACTIVE: active, IDLE: idle, STANDBY: stopped, SLEEP: stopped });
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	}
	const older = 'WDC WD100EFAX-example';
	expect(resolveVariant(older, matchSpec(older))).toMatchObject({ wattage: { ACTIVE: 5.7, IDLE: 2.8 } });
	expect(resolveVariant(older, matchSpec(older))?.rpm).toBeUndefined();
	for (const model of [
		'WDC WD140EFBX-example',
		'WDC WD80EFPZ-example',
		'WDC WD10JFCX',
		'prefix WDC WD140EFFX-example',
	]) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('older Red Pro revisions keep original power columns and distinguish physical RPM from class', () => {
	for (const [model, rpm, active, idle, stopped] of [
		['WD6001FFWX', 7200, 10.6, 7.4, 1.6],
		['WD5001FFWX', 7200, 10.6, 7.4, 1.6],
		['WD4001FFSX', 7200, 8.6, 6.5, 0.6],
		['WD3001FFSX', 7200, 8.6, 6.5, 0.6],
		['WD2001FFSX', 7200, 6.5, 4.9, 0.4],
		['WD6002FFWX', undefined, 9.1, 7.1, 1],
		['WD4002FFWX', undefined, 9.1, 5.8, 1],
		['WD101KFBX', undefined, 5.7, 2.8, 0.5],
	] as const) {
		const full = `WDC ${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe('Western Digital Red Pro');
		expect(v?.rpm).toBe(rpm);
		expect(v?.wattage).toEqual({ ACTIVE: active, IDLE: idle, STANDBY: stopped, SLEEP: stopped });
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_B', spec).source).toBe('fallback');
	}
	const ambiguous = 'WDC WD8001FFWX-example',
		spec = matchSpec(ambiguous);
	expect(resolveVariant(ambiguous, spec)).toBeNull();
	expect(describeDrive(ambiguous).researched).toBe(false);
	expect(spec.notes).toContain('conflicting power blocks');
	expect(resolveTierEntry('IDLE', spec).source).toBe('base');
	for (const [model, idle] of [
		['WD8003FFBX', 4.6],
		['WD102KFBX', 4.6],
		['WD6003FFBX', 3.7],
	] as const) {
		const full = `WDC ${model}-example`;
		expect(resolveVariant(full, matchSpec(full))?.wattage?.IDLE).toBe(idle);
	}
});

test('HC310 reference watts separate capacity and sector design without trusting coarse idle', () => {
	for (const [suffix, idle, b, c, active] of [
		['6TALE', 5.9, 4.7, 3.6, 7],
		['4TALE', 4.9, 3.9, 3, 6.1],
		['4TALA', 5.2, 4.2, 3.2, 6.6],
	] as const) {
		for (const security of ['1', '4']) {
			const model = `HGST HUS726T${suffix}6L${security}`,
				spec = matchSpec(model);
			expect(resolveVariant(model, spec)?.wattage).toEqual({
				IDLE: idle,
				IDLE_A: idle,
				IDLE_B: b,
				IDLE_C: c,
				STANDBY_Y: c,
				STANDBY_Z: 0.6,
				STANDBY: 0.6,
				SLEEP: 0.6,
				ACTIVE: active,
			});
			expect(resolveTierEntry('IDLE', spec).source).toBe('fallback');
			expect(resolveTierEntry('STANDBY_Y', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		}
	}
	for (const model of ['HGST HUS726T6TALA6L4', 'HGST HUS726T2TALA6L4', 'HGST HUS726T4TALE6L0']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('HC550 reference watts apply only to documented SATA cover models', () => {
	for (const prefix of ['', 'WDC ', 'WDC  ']) {
		for (const capacity of ['16', '18']) {
			for (const security of ['1', '4']) {
				const model = `${prefix}WUH7218${capacity}ALE6L${security}`,
					spec = matchSpec(model);
				expect(resolveVariant(model, spec)?.wattage).toEqual({
					IDLE: 5.6,
					IDLE_A: 5.6,
					IDLE_B: 3.6,
					IDLE_C: 3,
					STANDBY_Y: 3,
					STANDBY_Z: 1.1,
					STANDBY: 1.1,
					SLEEP: 1.1,
					ACTIVE: 6.5,
				});
				expect(resolveTierEntry('ACTIVE', spec).source).toBe('fallback');
				expect(resolveTierEntry('STANDBY_Y', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
			}
		}
	}
	for (const model of ['WUH721818ALE6L0', 'WUH721818ALE6L6', 'WUH721818ALN6L4', 'WUH721818AL5204']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('HC320 has its own power table and precise rotating standby while coarse idle remains unverified', () => {
	const model = 'HGST HUS728T8TALE6L4',
		spec = matchSpec(model);
	expect(spec.power_mgmt).toBe('both');
	expect(resolveVariant(model, spec)?.wattage).toEqual({
		IDLE: 7.4,
		IDLE_A: 7.4,
		IDLE_B: 6.1,
		IDLE_C: 4.5,
		STANDBY_Y: 4.5,
		STANDBY_Z: 0.6,
		STANDBY: 0.6,
		SLEEP: 0.6,
		ACTIVE: 8.8,
	});
	expect(resolveTierEntry('IDLE', spec).source).toBe('fallback');
	expect(resolveTierEntry('STANDBY_Y', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
	expect(spec.notes).toContain('not EPC factory timers');
	for (const other of [
		'HGST HUS728T8TALE6L1',
		'HGST HUS728T8TALA6L4',
		'HGST HUS728T8TALN6L4',
		'HGST HUS728T8TAL5204',
	]) {
		expect(resolveVariant(other, matchSpec(other))).toBeNull();
	}
});

test('original Red NAS models fill exact gaps while conflicting EFZX watts remain absent', () => {
	for (const [model, name, active, idle, stopped] of [
		['WD50EFRX', 'Western Digital Red Plus', 5.3, 3.4, 0.4],
		['WD7500BFCX', 'Western Digital Red (CMR)', 1.4, 0.6, 0.2],
	] as const) {
		const full = `WDC ${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe(name);
		expect(v?.rpm).toBeUndefined();
		expect(v?.wattage).toEqual({ ACTIVE: active, IDLE: idle, STANDBY: stopped, SLEEP: stopped });
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('fallback');
	}
	const conflict = 'WDC WD80EFZX-example',
		spec = matchSpec(conflict);
	expect(resolveVariant(conflict, spec)?.rpm).toBe(5640);
	expect(resolveVariant(conflict, spec)?.wattage).toBeUndefined();
	expect(spec.notes).toContain('conflicting manufacturer power tables');
	const neighbour = 'WDC WD80EFZZ-example';
	expect(resolveVariant(neighbour, matchSpec(neighbour))?.wattage?.IDLE).toBe(4.1);
	for (const model of ['WDC WD80EZZX-example', 'WDC WD120EMFZ-example', 'WDC WD7500BFCX']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('HC555 capacity tables remain scoped to documented upstream SATA models', () => {
	for (const [capacity, idle, b, c, stopped, active] of [
		['20', 5.3, 3.6, 3, 1.1, 6.4],
		['18', 5.3, 3.6, 3, 1.1, 6.4],
		['16', 5.1, 3.7, 3.1, 1.2, 6.2],
		['14', 4.8, 3.4, 3, 1.2, 5.8],
		['12', 4.6, 3.4, 2.9, 1.2, 5.7],
	] as const) {
		for (const pin of ['0', 'L']) {
			for (const security of ['0', '4']) {
				for (const prefix of ['', 'WDC ', 'WDC  ']) {
					const model = `${prefix}WUH7220${capacity}CLE6${pin}${security}`,
						spec = matchSpec(model),
						v = resolveVariant(model, spec);
					expect(spec.name).toBe('Western Digital Ultrastar DC HC555');
					expect(spec.power_mgmt).toBe('both');
					expect(v?.rpm).toBe(7200);
					expect(v?.wattage).toEqual({
						IDLE: idle,
						IDLE_A: idle,
						IDLE_B: b,
						IDLE_C: c,
						STANDBY_Y: c,
						STANDBY_Z: stopped,
						STANDBY: stopped,
						SLEEP: stopped,
						ACTIVE: active,
					});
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
		expect(resolveVariant(model, spec)?.wattage).toEqual({
			IDLE: 8,
			IDLE_A: 8,
			IDLE_B: 6.4,
			IDLE_C: 4.7,
			STANDBY_Y: 4.7,
			STANDBY_Z: 0.7,
			STANDBY: 0.7,
			SLEEP: 0.7,
			ACTIVE: 9.2,
		});
		expect(resolveTierEntry('ACTIVE', spec).source).toBe('fallback');
	}
	for (const prefix of ['WDC ', 'WDC  ']) {
		const model = `${prefix}WUH721414ALE6L4`,
			spec = matchSpec(model);
		expect(resolveVariant(model, spec)?.wattage).toEqual({
			IDLE: 5.4,
			IDLE_A: 5.5,
			IDLE_B: 3.5,
			IDLE_C: 3,
			STANDBY_Y: 3,
			STANDBY_Z: 1.1,
			STANDBY: 1.1,
			SLEEP: 1.1,
			ACTIVE: 6,
		});
		expect(resolveTierEntry('IDLE', spec).source).toBe('fallback');
	}
	for (const model of ['WDC WUS721010ALE6L4', 'WUS721010ALE604', 'WDC WUH721414ALE6L1']) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('Enterprise Capacity v4 and v6 standard tables stay separate from encrypted-model power', () => {
	for (const [models, idle, a, b, c, standby] of [
		[['ST6000NM0004', 'ST6000NM0024', 'ST6000NM0124', 'ST5000NM0084', 'ST5000NM0124'], 8, 7.85, 6.97, 4.43, 0.67],
		[['ST4000NM0004', 'ST4000NM0024', 'ST4000NM0124'], 5.23, 4.99, 4.4, 2.97, 0.68],
		[['ST2000NM0004', 'ST2000NM0024'], 3.71, 3.6, 3.19, 2.37, 0.69],
		[['ST8000NM0006', 'ST8000NM0016', 'ST10000NM0006', 'ST10000NM0016'], 4.42, 4.36, 2.98, 2.34, 0.8],
	] as const) {
		for (const model of models) {
			const spec = matchSpec(`${model}-example`),
				v = resolveVariant(`${model}-example`, spec);
			expect(spec.name).toBe('Seagate Enterprise Capacity 3.5 HDD');
			expect(spec.power_mgmt).toBe('epc');
			expect(v?.rpm).toBe(7200);
			expect(v?.wattage).toEqual({ IDLE: idle, IDLE_A: a, IDLE_B: b, IDLE_C: c, STANDBY: standby, STANDBY_Z: standby });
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
		expect(v?.rpm).toBe(7200);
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
		expect(v?.rpm).toBe(7200);
		expect(v?.wattage).toBeUndefined();
		expect(spec.notes).toContain('encryption adds controller power');
		expect(resolveTierEntry('IDLE_B', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Z', spec)).toMatchObject({ tier: 'sleep', source: 'researched' });
	}
	for (const [model, idle] of [
		['ST18000NM000J', 5.26],
		['ST16000NM000J', 5.08],
		['ST14000NM000J', 4.91],
		['ST12000NM000J', 4.64],
		['ST10000NM018G', 4.36],
		['ST20000NM007D', 5.57],
		['ST18000NM003D', 5.57],
		['ST16000NM001G', 5.09],
		['ST14000NM001G', 5.09],
		['ST12000NM001G', 4.81],
		['ST10000NM001G', 4.79],
		['ST8000NM000A', 7.64],
		['ST8000NM012A', 7.64],
		['ST6000NM021A', 6.44],
		['ST4000NM002A', 5.26],
		['ST2000NM001A', 4.54],
	] as const) {
		const full = `${model}-example`;
		expect(resolveVariant(full, matchSpec(full))?.wattage?.IDLE).toBe(idle);
	}
	for (const model of ['ST6000NM023A-example', 'ST6000NM027A-example']) {
		expect(describeDrive(model).generic).toBe(true);
	}
});

test('Exos M keeps its inconsistent normal-idle total absent and scopes the shared ISE table', () => {
	for (const model of ['ST24000NM001K', 'ST28000NM003K', 'ST30000NM004K', 'ST32000NM004K']) {
		const full = `${model}-3XX133`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe('Seagate Exos M');
		expect(spec.power_mgmt).toBe('epc');
		expect(v?.rpm).toBe(7200);
		expect(v?.wattage).toEqual({ IDLE_A: 6.696, IDLE_B: 4.125, IDLE_C: 3.136, STANDBY: 1.196, STANDBY_Z: 1.196 });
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
			expect(v?.rpm).toBe(7200);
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
	for (const [capacities, formats, idle, a, b, c, active] of [
		[['60', '50', '40'], ['E', 'N'], 7.3, 7.1, 5.8, 4.6, 9.1],
		[['20'], ['E', 'N'], 4.6, 4.5, 3.7, 3.1, 6.3],
		[['40'], ['A'], 7.1, 7, 5.8, 4.6, 8.8],
		[['20'], ['A'], 4.6, 4.5, 3.7, 3.1, 6.2],
	] as const) {
		for (const capacity of capacities) {
			for (const format of formats) {
				for (const security of ['0', '1', '4']) {
					const full = `HGST HUS7260${capacity}AL${format}61${security}`,
						spec = matchSpec(full),
						v = resolveVariant(full, spec);
					expect(spec.name).toBe('HGST Ultrastar 7K6000');
					expect(spec.power_mgmt).toBe('both');
					expect(v?.rpm).toBe(7200);
					expect(v?.wattage).toEqual({
						IDLE: idle,
						IDLE_A: a,
						IDLE_B: b,
						IDLE_C: c,
						STANDBY_Y: c,
						STANDBY_Z: 1,
						STANDBY: 1,
						SLEEP: 1,
						ACTIVE: active,
					});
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
		expect(resolveVariant(full, spec)?.wattage).toEqual({
			IDLE: 8.15,
			IDLE_A: 7.57,
			IDLE_B: 6.42,
			IDLE_C: 5.21,
			STANDBY: 0.68,
			STANDBY_Z: 0.68,
		});
		expect(spec.notes).toContain('A 1 s, B 2 min, C 4 min');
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
		expect(v?.rpm).toBe(7200);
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
		expect(v?.rpm).toBe(7200);
		expect(v?.wattage).toEqual({ ACTIVE: 7, IDLE_A: 5 });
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
		expect(v?.rpm).toBe(7200);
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
		expect(v?.rpm).toBe(7200);
		expect(v?.wattage).toEqual({ ACTIVE: 11.3 });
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
	for (const [models, idle, a, b, c, standby] of [
		[['ST6000NM0115', 'ST6000NM0125'], 6.26, 6.21, 5.23, 3.41, 0.55],
		[['ST4000NM0085', 'ST4000NM0115'], 5.45, 5.7, 4.63, 3.13, 0.63],
		[['ST2000NM0105', 'ST2000NM0125'], 4.25, 4.22, 3.57, 2.56, 0.74],
	] as const) {
		for (const model of models) {
			const full = `${model}-example`,
				spec = matchSpec(full),
				v = resolveVariant(full, spec);
			expect(spec.name).toBe('Seagate Enterprise Capacity 3.5 HDD');
			expect(spec.power_mgmt).toBe('epc');
			expect(v?.rpm).toBe(7200);
			expect(v?.wattage).toEqual({ IDLE: idle, IDLE_A: a, IDLE_B: b, IDLE_C: c, STANDBY: standby, STANDBY_Z: standby });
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
		expect(v?.rpm).toBe(7200);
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

test('native-512 Enterprise Capacity v5.1 and Exos 7E2 use their corrected shared table and longer C timer', () => {
	for (const model of ['ST1000NM0008', 'ST2000NM0008']) {
		const full = `${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.name).toBe('Seagate Enterprise Capacity 3.5 HDD');
		expect(spec.power_mgmt).toBe('epc');
		expect(v?.rpm).toBe(7200);
		expect(v?.wattage).toEqual({ IDLE: 4.64, IDLE_A: 4.74, IDLE_B: 3.8, IDLE_C: 2.73, STANDBY: 0.82, STANDBY_Z: 0.82 });
		expect(spec.notes).toContain('A 100 ms, B 2 min, C 10 min');
		expect(spec.notes).toContain('17 seconds maximum');
		expect(resolveTierEntry('IDLE_B', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
		expect(resolveTierEntry('STANDBY_Y', spec).source).toBe('fallback');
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
	for (const [model, power, watts] of [
		['ST8000AS0003', 'epc', { ACTIVE: 5.3, STANDBY: 0.4, STANDBY_Z: 0.4, SLEEP: 0.4 }],
		['ST8000AS0002', 'epc', { ACTIVE: 7.5, IDLE: 5 }],
		['ST6000AS0002', 'epc', { ACTIVE: 7.5, IDLE: 5 }],
		['ST5000AS0011', 'unknown', { ACTIVE: 5.5, IDLE: 3.5 }],
	] as const) {
		const full = `${model}-example`,
			spec = matchSpec(full),
			v = resolveVariant(full, spec);
		expect(spec.power_mgmt).toBe(power);
		expect(v?.rpm).toBeUndefined();
		expect(v?.wattage).toEqual(watts);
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
	for (const [family, models, active, idle] of [
		['Re', ['WD4000FYYZ', 'WD3000FYYZ'], 11.9, 8.1],
		['Re', ['WD2000FYYZ'], 9.1, 6.2],
		['Re', ['WD2004FBYZ', 'WD1004FBYZ'], 8.1, 5.9],
		['Se', ['WD6001F9YZ', 'WD5001F9YZ'], 10.6, 7.5],
		['Se', ['WD4000F9YZ', 'WD3000F9YZ'], 9.5, 8.1],
		['Se', ['WD2000F9YZ'], 7.3, 5.9],
		['Se', ['WD1002F9YZ'], 7.1, 4.6],
	] as const) {
		for (const model of models) {
			const full = `WDC ${model}-example`,
				spec = matchSpec(full),
				v = resolveVariant(full, spec);
			expect(spec.name).toBe(`Western Digital ${family}`);
			expect(spec.power_mgmt).toBe('unknown');
			expect(v?.rpm).toBe(7200);
			expect(v?.wattage).toEqual({ ACTIVE: active, IDLE: idle });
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
			expect(v?.rpm).toBe(7200);
			expect(v?.wattage).toEqual({
				ACTIVE: 8.1,
				IDLE: 5.9,
				IDLE_A: 5.2,
				IDLE_B: 5,
				IDLE_C: 2.8,
				STANDBY_Y: 2.8,
				STANDBY: 1.5,
				STANDBY_Z: 1.5,
			});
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
		expect(v?.rpm).toBe(5700);
		expect(v?.wattage).toEqual({
			ACTIVE: 6.2,
			IDLE: 4.9,
			IDLE_B: 4.9,
			IDLE_C: 4,
			STANDBY_Y: 3.3,
			STANDBY: 1,
			STANDBY_Z: 1,
			SLEEP: 1,
		});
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
	for (const [models, rpm, active, idle] of [
		[['ST3000NC002', 'ST3000NC000', 'ST2000NC001', 'ST2000NC000', 'ST1000NC001', 'ST1000NC000'], 7200, 8, 5.53],
		[['ST4000NC001', 'ST4000NC000'], 5900, 6.49, 4.59],
	] as const) {
		for (const model of models) {
			for (const suffix of ['', '-example']) {
				const full = model + suffix,
					spec = matchSpec(full),
					v = resolveVariant(full, spec);
				expect(spec.name).toBe('Seagate Constellation CS');
				expect(spec.power_mgmt).toBe('epc');
				expect(v?.rpm).toBe(rpm);
				expect(v?.wattage).toEqual({ ACTIVE: active, IDLE: idle, STANDBY: 0.77, STANDBY_Z: 0.77, SLEEP: 0.77 });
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
	for (const full of ['ST4000DM001-example', 'ST6000DM001-example', 'ST4000DM000extra-example', 'ST4000DM000']) {
		expect(resolveVariant(full, matchSpec(full))).toBeNull();
	}
});

test('Exos recertified catalog models use only their explicit RPM and Idle_A reference within upstream suffix limits', () => {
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
		expect(v?.rpm).toBe(7200);
		expect(v?.wattage).toEqual({ IDLE_A: 7.2 });
		expect(spec.notes).toContain('maximum random-read');
		expect(resolveTierEntry('IDLE_A', spec).source).not.toBe('researched');
		expect(resolveTierEntry('IDLE_C', spec).source).not.toBe('researched');
	}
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
		expect(v?.rpm).toBe(7200);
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
		'WUH722424ALE604',
		'HUH721212ALE601',
	]) {
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
	}
});

test('catalog-only HC560-A idle remains Idle_A while OEM normal-idle measurements retain their own rows', () => {
	for (const model of ['WUH722020ALE6L1', 'WUH722020ALE6L4']) {
		const v = resolveVariant(model, matchSpec(model));
		expect(v?.wattage?.IDLE_A).toBe(6.1);
		expect(v?.wattage?.IDLE).toBeUndefined();
	}
	for (const [model, idle] of [
		['WUH722020BLE6L4', 5.8],
		['WUH722222ALE6L4', 5.7],
		['WUH722424ALE6L4', 5.5],
		['WUH722422ALE6L4', 5.5],
		['WUH721818ALE6L4', 5.6],
	] as const) {
		expect(resolveVariant(model, matchSpec(model))?.wattage?.IDLE).toBe(idle);
		expect(resolveTierEntry('IDLE', matchSpec(model)).source).toBe('fallback');
	}
});
