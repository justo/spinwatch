import { expect, test } from 'bun:test';
import { describeDrive, matchSpec, resolveTierEntry, resolveVariant } from './index';

test.each([
	'MM0500EANCR',
	'FUJITSU MHZ2320BH G2',
	'SAMSUNG HM100UX',
	'HGST HTS721010A9E630',
	'TOSHIBA MQ01ABD100',
	'ST2000LM015-2E8174',
	'ST2000LX001-1RG174',
	'ST1500LM003-9YH148',
	'ST2000NX0253-2B4174',
	'WDC WD5000BEKT-00KA9T0',
	'WDC WD1000DHTZ-04N21V0',
	'WDC WD7500BFCX-68N6GN0',
	'wdc wd10jfcx-68n6gn0',
])('returns the generic profile for 2.5-inch HDD %s', model => {
	expect(describeDrive(model).generic).toBe(true);
	expect(resolveVariant(model, matchSpec(model))).toBeNull();
});

test.each([
	['VB0250EAVER', 'HP 250GB SATA disk VB0250EAVER'],
	['FUJITSU MPG3409AT', 'Fujitsu MPA..MPG'],
	['HTC426060G8CE00', 'Hitachi Travelstar C4K60'],
	['ST2000DX002-2DV164', 'Seagate FireCuda 3.5 SSHD'],
	['WDC WD7500AURS-630SXY0', 'Western Digital AV-GP (AF)'],
	['WDC WD80EZZX-11CSGA0', 'Western Digital Red (CMR)'],
	['WDC WD10EFRX-68FYTN0', 'Western Digital Red Plus'],
])('preserves family matching for %s', (model, family) => {
	expect(matchSpec(model).name).toBe(family);
});

test.each([
	['ST18000VN000-example', 'Seagate IronWolf', 7200, 5.26],
	['HGST HDN721010ALE604', 'HGST Deskstar NAS', 7200, 5.1],
	['WDC WD242KRYZ-example', 'Western Digital Gold', 7200, 5.6],
	['WDC WD203KRYZ-example', 'Western Digital Gold', 7200, 5.3],
	['WDC WD202KRYZ-example', 'Western Digital Gold', 7200, 5.8],
	['WDC WD142KRYZ-example', 'Western Digital Gold', 7200, 5.6],
	['WDC WD122KRYZ-example', 'Western Digital Gold', 7200, 8.4],
	['WDC WD103KRYZ-example', 'Western Digital Gold', 7200, 8.3],
	['WUH722222ALE6L1', 'Western Digital Ultrastar DC HC570', 7200, 5.7],
	['WDC WUH722222ALE6L1', 'Western Digital Ultrastar DC HC570', 7200, 5.7],
	['WDC  WUH722222ALE6L1', 'Western Digital Ultrastar DC HC570', 7200, 5.7],
	['WDC WD80EAAZ-example', 'Western Digital Blue (CMR)', 5640, 3.4],
	['WDC WD100EAGZ-example', 'Western Digital Blue (CMR)', 7200, 6.1],
	['WDC WD120EAGZ-example', 'Western Digital Blue (CMR)', 7200, 6.1],
	['WDC WD30EZZX-example', 'Western Digital Blue (CMR)', 5400, 2.9],
	['WDC WD40EZZX-example', 'Western Digital Blue (CMR)', 5400, 2.9],
	['WDC WD3200AAKS-example', 'Western Digital Caviar Blue (SATA)', 7200, 4.92],
	['WDC WD3200AAJS-example', 'Western Digital Caviar Blue Serial ATA', 7200, 4.92],
	['WDC WD800AAJS-example', 'Western Digital Caviar Blue Serial ATA', 7200, 4.92],
	['WDC WD5000AAKB-example', 'Western Digital Caviar Blue EIDE', 7200, 7.7],
	['WDC WD5000AAKX-example', 'Western Digital Blue (CMR)', 7200, 5.6],
	['WDC WD2001FASS-example', 'Western Digital Caviar Black', 7200, 8.2],
	['WDC WD4001FAEX-example', 'Western Digital Black', 7200, 8.1],
	['ST1000DM014-example', 'Seagate BarraCuda 3.5 (SMR)', 7200, undefined],
] as const)('%s reaches its own documented family and power table', (model, family, rpm, idle) => {
	const spec = matchSpec(model);
	const variant = resolveVariant(model, spec);
	expect(spec.name).toBe(family);
	expect(variant?.rpm).toBe(rpm);
	expect(variant?.wattage?.IDLE).toBe(idle);
	expect(describeDrive(model).generic).toBe(false);
});

test('Caviar Blue keeps agreeing WD10EALS values and leaves the read/write estimate empty', () => {
	const model = 'WDC WD10EALS-example';
	const spec = matchSpec(model);
	expect(resolveVariant(model, spec)?.wattage).toEqual({ IDLE: 6.1, STANDBY: 0.7, SLEEP: 0.7 });
	const neighbour = 'WDC WD7500AAKS-example';
	expect(resolveVariant(neighbour, matchSpec(neighbour))).toBeNull();
});

test('Caviar Black revisions retain the same rotation speed and give different power figures', () => {
	const model = 'WDC WD1001FALS-example';
	const spec = matchSpec(model);
	expect(spec.name).toBe('Western Digital Caviar Black');
	expect(resolveVariant(model, spec)?.rpm).toBe(7200);
	expect(resolveVariant(model, spec)?.wattage).toBeUndefined();
});

test('3.5-inch WD AV-GP keeps model-specific watts and an unknown spindle speed', () => {
	for (const model of ['WDC WD7500AVDS-example', 'WDC WD7500AURS-630SXY0']) {
		const variant = resolveVariant(model, matchSpec(model));
		expect(variant?.wattage).toEqual({ ACTIVE: 4.9, IDLE: 4.2, STANDBY: 0.4, SLEEP: 0.4 });
		expect(variant?.rpm).toBeUndefined();
	}
	const other = 'WDC WD30EURS-example';
	expect(resolveVariant(other, matchSpec(other))).toBeNull();
});

test('Ultrastar HC680 and 4Kn HC690 profiles preserve their own specification scope', () => {
	const hc680 = 'WDC WSH722880ALN6L4';
	const hc680Spec = matchSpec(hc680);
	expect(hc680Spec.power_mgmt).toBe('both');
	expect(resolveTierEntry('STANDBY_Y', hc680Spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
	expect(resolveVariant(hc680, hc680Spec)).toMatchObject({
		rpm: 7200,
		wattage: { ACTIVE: 7.65, IDLE_C: 3.2, STANDBY_Z: 1.2 },
	});
	const smaller = 'WSH722870ALN6L1';
	expect(resolveVariant(smaller, matchSpec(smaller))?.wattage).toBeUndefined();

	const hc690 = 'WSH723200ALN6L4';
	expect(resolveVariant(hc690, matchSpec(hc690))?.wattage?.ACTIVE).toBe(7.58);
	for (const model of ['WSH723200ALN604', 'WDC WSH723220ALN604']) {
		const spec = matchSpec(model);
		expect(spec.name).toBe('Western Digital Ultrastar DC HC690');
		expect(spec.power_mgmt).toBe('unknown');
		const variant = resolveVariant(model, spec);
		expect(variant?.rpm).toBe(7200);
		expect(variant?.wattage).toEqual({ IDLE_A: 5.5 });
	}
});

test('Toshiba OEM desktop and NAS models retain their own power evidence', () => {
	const desktop = describeDrive('TOSHIBA MD10ACA22T');
	expect(desktop.name).toBe('Toshiba MD10ACA Desktop HDD');
	expect(desktop.variant?.rpm).toBe(7200);
	expect(desktop.variant?.wattage).toBeUndefined();
	expect(describeDrive('TOSHIBA MD10ACA24T').generic).toBe(true);

	const earlier = describeDrive('TOSHIBA MD07ACA12T');
	expect(earlier.name).toBe('Toshiba MD07ACA Desktop HDD');
	expect(earlier.variant?.wattage).toEqual({ IDLE_A: 4.54 });

	const nas = describeDrive('TOSHIBA MN10ACA20T');
	expect(nas.name).toBe('Toshiba N300/MN NAS HDD');
	expect(nas.variant?.wattage).toEqual({ ACTIVE: 8.02, IDLE_A: 4.41 });
});

test('MG09ACP uses the published read/write value and MG09ACA keeps Idle A separate', () => {
	const standard = describeDrive('TOSHIBA MG09ACA18TE');
	expect(standard.variant?.wattage?.IDLE_A).toBe(4.16);
	expect(standard.variant?.wattage?.IDLE).toBeUndefined();

	const sed = describeDrive('TOSHIBA MG09ACP18TE');
	expect(sed.name).toBe('Toshiba MG09ACP Enterprise Capacity HDD');
	expect(sed.variant?.rpm).toBe(7200);
	expect(sed.variant?.wattage).toEqual({ ACTIVE: 8.35 });
	expect(describeDrive('TOSHIBA MG09ACP18TEY').generic).toBe(true);
});

test.each([
	['TOSHIBA MG10ACA18TEY', 7.86, 4.17],
	['TOSHIBA MG10ACP20TA', 8.11, 4.38],
	['TOSHIBA MG11ACP20TE', 8.11, 4.35],
] as const)('%s reports the named active-idle measurement', (model, active, idle) => {
	const variant = describeDrive(model).variant;
	expect(variant?.rpm).toBe(7200);
	expect(variant?.wattage).toEqual({ ACTIVE: active, IDLE_A: idle });
});

test.each([
	['TOSHIBA MN09ACA18T', 4.14],
	['TOSHIBA MN09ACA16T', 4.14],
	['TOSHIBA MN09ACA14T', 3.77],
	['TOSHIBA MN09ACA12T', 3.3],
	['TOSHIBA MN11ACA22TS', 4.35],
	['TOSHIBA HDWG460UZSVA', 4.93],
	['TOSHIBA HDWG51A', 3.3],
] as const)('%s uses its documented active-idle figure', (model, idle) => {
	const profile = describeDrive(model);
	expect(matchSpec(model).name).toBe('Toshiba N300/MN NAS HDD');
	expect(profile.variant?.rpm).toBe(7200);
	expect(profile.variant?.wattage?.IDLE_A).toBe(idle);
	expect(profile.variant?.wattage?.IDLE).toBeUndefined();
});

test.each([
	['62C', 8.02, 4.35, 0.61],
	['62A', 8.02, 4.41, 0.66],
	['51G', 7.48, 4.14, 0.42],
	['51E', 7.38, 3.77, 0.41],
	['51C', 6.85, 3.3, 0.41],
	['51A', 6.85, 3.3, 0.41],
	['71A', 9.07, 5.74, 0.58],
	['780', 9.07, 5.74, 0.58],
	['760', 8.19, 4.92, 0.57],
	['740', 7.43, 4.14, 0.57],
	['160', 9.48, 7.22, 0.67],
] as const)(
	'X300 HDWR%s keeps its own detailed power row and unverified state mappings',
	(code, active, idleA, standby) => {
		for (const suffix of ['', 'UZSVA']) {
			const model = `TOSHIBA HDWR${code}${suffix}`,
				spec = matchSpec(model);
			expect(spec.name).toBe('Toshiba X300');
			expect(resolveVariant(model, spec)?.wattage).toEqual({ ACTIVE: active, IDLE_A: idleA, STANDBY: standby });
			expect(spec.power_mgmt).toBe('unknown');
			expect(resolveTierEntry('IDLE', spec).source).toBe('base');
		}
	},
);

test('Synology Plus uses its local family for exact model strings', () => {
	for (const model of ['Synology HAT3310-12T', 'HAT3310-12T']) {
		const profile = describeDrive(model);
		expect(profile.name).toBe('Synology Plus');
		expect(profile.variant).toMatchObject({ rpm: 7200, wattage: { ACTIVE: 6.85, IDLE_A: 3.3 } });
		expect(profile.researched).toBe(false);
	}
	expect(describeDrive('Synology HAT3310-12T-extra').generic).toBe(true);
	expect(describeDrive('Synology HAT3300-12T').name).toBe('Seagate IronWolf');
});

test('Synology Enterprise uses generation-specific active-idle figures', () => {
	const older = describeDrive('Synology HAT5310-20T');
	const newer = describeDrive('HAT5320-20T');
	expect(older.name).toBe('Synology Enterprise');
	expect(newer.name).toBe('Synology Enterprise');
	expect(older.variant?.wattage).toEqual({ ACTIVE: 8.11, IDLE_A: 4.38 });
	expect(newer.variant?.wattage).toEqual({ ACTIVE: 8.11, IDLE_A: 4.35 });
	expect(describeDrive('HAT5320-22T').generic).toBe(true);
});

test('Synology SAS uses its own specifications for the same-capacity Enterprise drive', () => {
	const sas = describeDrive('SYNOLOGY HAS5320-24T');
	const sata = describeDrive('Synology HAT5320-24T');
	expect(sas.name).toBe('Synology Enterprise SAS');
	expect(sas.variant?.wattage).toEqual({ ACTIVE: 8.57, IDLE_A: 4.83 });
	expect(sata.variant?.wattage).toEqual({ ACTIVE: 8.11, IDLE_A: 4.35 });
});

test('N300 Pro power rows follow the documented part numbers', () => {
	const standard = describeDrive('TOSHIBA HDWG480UZSVA');
	const pro = describeDrive('TOSHIBA HDWG480UZSVB');
	expect(standard.variant?.wattage?.IDLE_A).toBe(5.61);
	expect(pro.variant?.wattage).toEqual({ ACTIVE: 8.7, IDLE_A: 5.62, STANDBY: 0.41 });
	expect(pro.researched).toBe(false);
	expect(describeDrive('TOSHIBA HDWG740UZSVD').variant?.wattage?.STANDBY).toBe(0.57);
	expect(describeDrive('TOSHIBA HDWG740UZSVB').variant).toBeNull();
	expect(describeDrive('TOSHIBA HDWG82E').variant?.wattage?.STANDBY).toBeUndefined();
	expect(describeDrive('TOSHIBA HDWG82EUZSVB').variant?.wattage?.STANDBY).toBe(0.58);
});

test('X300 Pro uses exact bulk parts and omits watts where catalog revisions disagree', () => {
	const pro = describeDrive('TOSHIBA HDWR62AUZSVB');
	expect(pro.name).toBe('Toshiba X300 Pro');
	expect(pro.variant?.wattage).toEqual({ ACTIVE: 8.02, IDLE_A: 4.41 });
	expect(pro.researched).toBe(false);
	expect(describeDrive('TOSHIBA HDWR62AUZSVA').name).toBe('Toshiba X300');
	for (const part of ['780', '760', '740']) {
		const profile = describeDrive(`TOSHIBA HDWR${part}UZSVB`);
		expect(profile.name).toBe('Toshiba X300 Pro');
		expect(profile.variant?.rpm).toBe(7200);
		expect(profile.variant?.wattage).toBeUndefined();
	}
});

test('S300 AI uses the surveillance part numbers ahead of enterprise prefix matches', () => {
	const surveillance = describeDrive('TOSHIBA MG11ACA16TE-V');
	expect(surveillance.name).toBe('Toshiba S300 AI');
	expect(surveillance.variant?.wattage).toEqual({ ACTIVE: 7.41, IDLE_A: 3.66 });
	expect(surveillance.researched).toBe(false);
	expect(describeDrive('TOSHIBA MG11ACA16TE').name).toBe('Toshiba MG11 Cloud-scale Capacity HDD');
});

test('new P300 SMR uses its own 7200 RPM generation without inheriting command capability', () => {
	for (const suffix of ['', 'UZSVA']) {
		const model = `TOSHIBA HDWD320${suffix}`,
			spec = matchSpec(model);
		expect(spec.name).toBe('Toshiba P300 (SMR)');
		expect(resolveVariant(model, spec)).toMatchObject({
			rpm: 7200,
			wattage: { ACTIVE: 5.21, IDLE_A: 2.92, STANDBY: 0.32 },
		});
		expect(resolveVariant(model, spec)?.wattage?.IDLE).toBeUndefined();
		expect(spec.states).toBeUndefined();
	}
});

test('local recognition does not promote catalog-only physical-state confidence', () => {
	for (const model of [
		'WDC WD80EAAZ-example',
		'WDC WD100EAGZ-example',
		'WDC WD242KRYZ-example',
		'TOSHIBA MN09ACA18T',
		'TOSHIBA MN11ACA22TS',
	]) {
		const spec = matchSpec(model);
		expect(spec.power_mgmt).toBe('unknown');
		expect(resolveTierEntry('IDLE', spec).source).toBe('base');
		expect(resolveTierEntry('IDLE_C', spec).source).toBe('base');
	}
	const hc570 = matchSpec('WUH722222ALE6L1');
	expect(resolveTierEntry('IDLE_C', hc570)).toMatchObject({ tier: 'low_power', source: 'researched' });
	expect(resolveTierEntry('STANDBY_Y', hc570)).toMatchObject({ tier: 'low_power', source: 'researched' });
	expect(resolveTierEntry('ACTIVE or IDLE', hc570).source).toBe('fallback');
});

test.each([
	['ST8000DM008', 9.25, 7.06, 7, 5.86, 3.53, 0.93, undefined],
	['ST6000DM006', 9.25, 7.06, 7, 5.86, 3.53, 0.93, undefined],
	['ST4000DM008', 7.57, 5.43, 5.48, 4.56, 1.89, 0.98, undefined],
	['ST2000DM012', 6.6, undefined, 4.59, 3.83, 1.82, 1.06, undefined],
	['ST14000DM001', 7.32, 5.07, 4.88, 3.24, 2.52, 1.17, 1.35],
	['ST12000DM001', 7.32, 5.07, 4.88, 3.24, 2.52, 1.17, 1.35],
	['ST10000DM001', 7.32, 5.07, 4.88, 3.24, 2.52, 1.17, 1.35],
] as const)(
	'BarraCuda Pro %s uses its documented generation and EPC behavior',
	(code, active, idle, a, b, c, standby, sleep) => {
		const model = `${code}-example`,
			spec = matchSpec(model),
			watts = resolveVariant(model, spec)?.wattage;
		expect(spec.name).toBe('Seagate BarraCuda Pro');
		expect(spec.power_mgmt).toBe('epc');
		expect(watts).toMatchObject({ IDLE_A: a, IDLE_B: b, IDLE_C: c, STANDBY: standby, STANDBY_Z: standby });
		expect(watts?.IDLE).toBe(idle);
		expect(watts?.SLEEP).toBe(sleep);
		expect(watts?.ACTIVE).toBe(active);
		expect(resolveTierEntry('IDLE_B', spec)).toMatchObject({ tier: 'spinning', source: 'researched' });
		expect(resolveTierEntry('IDLE_C', spec)).toMatchObject({ tier: 'low_power', source: 'researched' });
	},
);

test('SpinPoint F3 uses the explicit capacity groups in Samsung’s power table', () => {
	for (const [model, active] of [
		['SAMSUNG HD163GJ', 5.8],
		['SAMSUNG HD164GJ', 5.8],
		['SAMSUNG HD253GJ', 5.8],
		['SAMSUNG HD254GJ', 5.8],
		['SAMSUNG HD323HJ', 6.1],
		['SAMSUNG HD324HJ', 6.1],
		['SAMSUNG HD502HJ', 6.1],
		['SAMSUNG HD754JJ', 7.4],
		['SAMSUNG HD103SJ', 7.4],
	] as const) {
		const spec = matchSpec(model);
		expect(spec.name).toBe('SAMSUNG SpinPoint F3');
		const watts = resolveVariant(model, spec)?.wattage;
		expect(watts).toMatchObject({ STANDBY: 1, SLEEP: 1 });
		expect(watts?.ACTIVE).toBe(active);
	}
});

test('local patterns preserve model, interface, security, prefix and packaging boundaries', () => {
	for (const model of [
		'ST18000VN001-example',
		'ST18000VN000',
		'prefix ST18000VN000-example',
		'TOSHIBA MN09ACA18TS',
		'TOSHIBA MN09SCA18T',
		'TOSHIBA MN11ACA22T',
		'TOSHIBA MN11ACA22TSextra',
		'HGST HDN721010ALE601',
		'HGST HDN721010AL5204',
		'HGST HDN721010ALE604extra',
		'WD242KRYZ-example',
		'WDC WD242KRYZ',
		'WDC WD243KRYZ-example',
		'WD80EAAZ-example',
		'WDC WD100EAGZ',
		'prefix WDC WD100EAGZ-example',
		'WDC WD140EAGZ-example',
		'WUH722222ALE6L2',
		'WUH722222ALN6L1',
		'WUH722222ALE601',
		'WUH722222AL5201',
		'WUH722222ALE6L1extra',
		'TOSHIBA HDWR51H',
		'TOSHIBA HDWR62AUZSVC',
		'TOSHIBA HDWR160UZSVB',
		'TOSHIBA HDWR62Aextra',
		'TOSHIBA HDWD320UZSVC',
		'ST8000DM009-example',
		'ST6000DM007-example',
		'ST4000DM009-example',
		'ST2000DM013-example',
		'ST14000DM002-example',
	])
		expect(resolveVariant(model, matchSpec(model))).toBeNull();
});
