import { describe, expect, test } from 'bun:test';
import { releaseOf, remedyWriteRole } from '@spinwatch/shared';
import { firstTarget, verifiedOn, versionGate } from './version';

describe('releaseOf', () => {
	const cases: [string | null | undefined, string | null][] = [
		['25.10.7', '25.10'],
		['25.10', '25.10'],
		['25.10.0.1', '25.10'],
		['TS-25.10.7', '25.10'],
		['TrueNAS-SCALE-25.10.1', '25.10'],
		['TrueNAS-25.04.2.4', '25.04'],
		['25.4.2', '25.04'],
		['26.0.0-BETA.3', '26.00'],
		['TS-27.0.0-RC.1', '27.00'],
		// system.info's `version`, as captured on the rigs (#439).
		['27.0.0-RC.1', '27.00'],
		['24.10.2', '24.10'],
		['', null],
		[null, null],
		[undefined, null],
		['nightly', null],
		['5.10', null],
	];
	for (const [input, want] of cases) {
		test(`${JSON.stringify(input)} → ${want}`, () => expect(releaseOf(input)).toBe(want));
	}
});

describe('versionGate', () => {
	const targets = [{ release: '25.10', verifiedIn: 'TS-25.10.7' }];
	test('a 25.10 point release is targeted', () => {
		for (const v of ['25.10.0', '25.10.7', 'TrueNAS-SCALE-25.10.1']) expect(versionGate(targets, v)).toBe('targeted');
	});
	test('a later release is targeted, so a TrueNAS upgrade does not switch it off', () => {
		for (const v of ['26.0.0-BETA.3', '27.0.0', '27.1.0', '28.0.0']) expect(versionGate(targets, v)).toBe('targeted');
	});
	test('an earlier release is untargeted', () => {
		for (const v of ['25.04.2', '24.10.2', '25.4.2']) expect(versionGate(targets, v)).toBe('untargeted');
	});
	test('no readable version is unknown, never a guess', () => {
		for (const v of [null, '', 'garbage']) expect(versionGate(targets, v)).toBe('unknown');
	});
	test('several targets match any of them', () => {
		const two = [...targets, { release: '26.0', verifiedIn: 'TS-26.0.0' }];
		expect(versionGate(two, '26.0.1')).toBe('targeted');
		expect(versionGate(two, '25.04.1')).toBe('untargeted');
	});
	test('the earliest target is the floor, in any order', () => {
		const two = [
			{ release: '27.0', verifiedIn: 'TS-27.0.0' },
			{ release: '25.10', verifiedIn: 'TS-25.10.7' },
		];
		expect(firstTarget(two)).toBe('25.10');
		expect(versionGate(two, '25.10.1')).toBe('targeted');
		expect(versionGate([], '25.10.1')).toBe('untargeted');
	});
});

describe('verifiedOn', () => {
	const two = [
		{ release: '25.10', verifiedIn: 'TS-25.10.7' },
		{ release: '27.0', verifiedIn: 'TS-27.0.0' },
	];
	test('only the named trains are verified', () => {
		for (const v of ['25.10.7', '27.0.0', 'TS-27.0.1']) expect(verifiedOn(two, v)).toBe(true);
		for (const v of ['27.1.0', '28.0.0', '25.04.2', null]) expect(verifiedOn(two, v)).toBe(false);
	});
});

describe('remedyWriteRole', () => {
	test('27 and later grant SYSTEM_CRON_WRITE only through Full Admin', () => {
		for (const v of ['27.0.0', 'TS-27.0.1', '28.0.0']) expect(remedyWriteRole(v)).toBe('Full Admin');
		for (const v of ['25.10.7', '25.04.2.6', '26.0.0-BETA.3', null, 'garbage'])
			expect(remedyWriteRole(v)).toBe('SYSTEM_CRON_WRITE');
	});
});
