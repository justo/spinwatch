import { describe, expect, test } from 'bun:test';
import { findModel, parseDoc } from './v2-schema';

const DOC = `
schema_version: 2
models:
  drive-1: { names: ['ACME A1', 'ACME  A1'], family: Acme, rpm: 7200, power_mgmt: both, states: map, watts: table, apm: policy }
  drive-2: { patterns: ['^A2-.+$'], family: Acme, rpm: 5400, rpm_source: datasheet }
state_maps:
  map: { IDLE_C: { tier: low_power, note: Slower }, STANDBY: sleep }
power_tables:
  table: { source: datasheet, watts: { IDLE: 5, STANDBY: 0 } }
apm_policies:
  policy: { exclusive_with_epc: true, bands: [{ min: 1, max: 63, deepest: reduced_rpm, delay: { at_min_s: 600 } }] }
`;
const swap = (from: string, to: string) => {
	expect(DOC).toContain(from);
	return () => parseDoc(DOC.replace(from, () => to));
};

test('reads references, shorthand tiers, notes, exact aliases and part-number tails', () => {
	const doc = parseDoc(DOC);
	expect(doc.stateMaps.get('map')).toEqual({
		IDLE_C: { tier: 'low_power', note: 'Slower' },
		STANDBY: { tier: 'sleep' },
	});
	for (const [device, id] of [
		['ACME A1', 'drive-1'],
		['acme  a1', 'drive-1'],
		['A2-XYZ', 'drive-2'],
		['ACME   A1', undefined],
		['ACME A1 ', undefined],
		['ACME A12', undefined],
		['A2', undefined],
		['A2-', undefined],
	] as const)
		expect(findModel(doc, device)?.id).toBe(id!);
	expect(doc.models.get('drive-2')).toMatchObject({ power_mgmt: 'unknown', rpm_source: 'datasheet' });
	expect(doc.models.get('drive-2')).not.toHaveProperty('watts');
});

describe('rejects', () => {
	test.each([
		['an unsupported version', 'schema_version: 2', 'schema_version: 3', 'unsupported schema_version'],
		['a quoted version', 'schema_version: 2', "schema_version: '2'", 'unsupported schema_version'],
		['an unknown top-level key', 'state_maps:', 'extras: {}\nstate_maps:', "unknown key 'extras'"],
		['an unknown model key', 'rpm: 7200', 'speed: 7200', "unknown key 'speed'"],
		['an unknown state key', 'STANDBY: sleep', 'STANDBY_X: sleep', "unknown state 'STANDBY_X'"],
		['a pseudo-state', 'STANDBY: sleep', 'UNREADABLE: sleep', "unknown state 'UNREADABLE'"],
		['an invalid tier', 'STANDBY: sleep', 'STANDBY: asleep', "invalid value 'asleep'"],
		['an unknown state-entry key', 'note: Slower', 'notes: Slower', "unknown key 'notes'"],
		['an unknown table key', '{ source: datasheet, watts', '{ from: x, source: datasheet, watts', "unknown key 'from'"],
		['an unknown watt state', 'IDLE: 5', 'IDEL: 5', "unknown state 'IDEL'"],
		['negative watts', 'IDLE: 5', 'IDLE: -5', 'finite, non-negative'],
		['infinite watts', 'IDLE: 5', 'IDLE: .inf', 'finite, non-negative'],
		['not-a-number watts', 'IDLE: 5', 'IDLE: .nan', 'finite, non-negative'],
		['quoted watts', 'IDLE: 5', "IDLE: '5'", 'finite, non-negative'],
		['an unknown source', 'source: datasheet, watts', 'source: forum, watts', "invalid value 'forum'"],
		['a fractional sample count', 'watts: { IDLE: 5', 'samples: 1.5, watts: { IDLE: 5', 'samples: must be a positive'],
		['a blank sample count', 'watts: { IDLE: 5', 'samples: null, watts: { IDLE: 5', 'samples: must be a positive'],
		[
			'a scope without models',
			'state_maps:',
			'legacy_scopes: { Other: [A1] }\nstate_maps:',
			"no model belongs to 'Other'",
		],
		['a zero rpm', 'rpm: 5400', 'rpm: 0', 'positive integer'],
		['a dangling state map', 'states: map', 'states: other', "no state_maps record 'other'"],
		['a dangling power table', 'watts: table', 'watts: other', "no power_tables record 'other'"],
		['a dangling APM policy', 'apm: policy', 'apm: other', "no apm_policies record 'other'"],
		['an inherited property as a reference', 'states: map', 'states: constructor', 'no state_maps record'],
		['an unused record', ', states: map', '', 'no model uses it'],
		['a repeated model id', 'drive-2:', 'drive-1:', 'Map keys must be unique'],
		[
			'a repeated record id',
			'  table: {',
			'  table: { source: review, watts: { IDLE: 9 } }\n  table: {',
			'must be unique',
		],
		['a repeated state', 'IDLE: 5', 'IDLE: 5, IDLE: 6', 'Map keys must be unique'],
		['a name owned twice', "['^A2-.+$']", "['^A2-.+$'], names: ['acme a1']", 'claim the same device string'],
		['a name repeated in one model', "'ACME  A1'", "'Acme A1'", 'claim the same device string'],
		['a name inside another pattern', "'ACME  A1'", "'A2-7'", 'claim the same device string'],
		['a pattern inside another pattern', "'^A2-.+$'", "'^A2-.+$', '^A2-B-.*$'", 'claim the same device string'],
		['an unanchored pattern', "'^A2-.+$'", "'A2-.+'", 'must be ^part-number'],
		['an open-ended pattern', "'^A2-.+$'", "'^.+-.+$'", 'must start with a literal part number'],
		['a pattern with alternatives', "'^A2-.+$'", "'^A(2|3)-.+$'", 'must start with a literal part number'],
		['a model without names', "names: ['ACME A1', 'ACME  A1'], ", '', 'must list names or patterns'],
		['a padded name', "'ACME  A1'", "'ACME  A1 '", 'invalid name'],
		['two source labels', 'power_mgmt: both,', 'power_mgmt: both, rpm_source: review,', 'one source label'],
		['an rpm source without rpm', 'rpm: 5400, ', '', 'rpm_source needs an rpm'],
		['APM on an EPC-only model', 'power_mgmt: both', 'power_mgmt: epc', 'needs power_mgmt apm or both'],
		['an APM level below range', 'min: 1,', 'min: 0,', '1-254'],
		['an APM level above range', 'max: 63', 'max: 255', '1-254'],
		['an inverted APM band', 'min: 1,', 'min: 64,', 'not inverted'],
		['a fractional APM level', 'max: 63', 'max: 63.5', 'must be integers'],
		['overlapping APM bands', 'bands: [', 'bands: [{ min: 63, max: 70, deepest: normal_idle }, ', 'more than one band'],
		['an unknown APM target', 'reduced_rpm', 'slow', "invalid value 'slow'"],
		['a delay on normal idle', 'deepest: reduced_rpm', 'deepest: normal_idle', 'no deeper transition'],
		['a negative delay at the far end', 'at_min_s: 600', 'at_min_s: 600, step_s: -10', 'at both ends'],
		['a missing delay start', 'at_min_s: 600', 'step_s: 60', 'at both ends'],
		['an unknown delay key', 'at_min_s: 600', 'at_min_s: 600, unit: s', "unknown key 'unit'"],
	])('%s', (_what, from, to, message) => {
		expect(swap(from, to)).toThrow(message);
	});
});

test('tables with equal watts stay separate records', () => {
	const twin = parseDoc(
		DOC.replace('rpm_source: datasheet', 'watts: twin').replace(
			'power_tables:',
			'power_tables:\n  twin: { source: datasheet, watts: { IDLE: 5, STANDBY: 0 } }',
		),
	);
	expect([...twin.powerTables.keys()]).toEqual(['twin', 'table']);
});
