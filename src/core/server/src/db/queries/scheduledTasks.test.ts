import { describe, expect, test } from 'bun:test';
import { openMemoryDb } from '../index';
import {
	loadScheduledTasks,
	readRegistry,
	reconcileScheduledTasks,
	retireAllScheduledTasks,
	type TaskRegistry,
} from './scheduledTasks';

const T0 = 1_700_000_000;

const scrub = {
	kind: 'scrub',
	id: 1,
	name: '',
	datasets: ['tank'],
	paths: [],
	threshold_days: 35,
	schedule: { minute: '00', hour: '00', dom: '*', month: '*', dow: '7' },
};
const rsync = {
	kind: 'rsync',
	id: 6,
	name: 'Mirror docs',
	datasets: ['tank/docs'],
	paths: ['/mnt/tank/docs'],
	schedule: { minute: '15', hour: '*/6', dom: '*', month: '*', dow: '*' },
};

function registry(tasks: unknown[], covered = ['scrub', 'rsync'], timezone = 'UTC'): TaskRegistry {
	return readRegistry({ timezone, covered, tasks })!;
}

describe('readRegistry', () => {
	test('no timezone is no registry, so nothing is retired on it', () => {
		expect(readRegistry({ covered: ['scrub'], tasks: [scrub] })).toBeNull();
	});

	test('a schedule missing a field is dropped, not widened to every minute', () => {
		const partial = { ...scrub, schedule: { hour: '00', dom: '*', month: '*', dow: '7' } };
		expect(registry([partial]).tasks).toHaveLength(0);
	});

	test('drops entries it cannot read and kinds it does not know', () => {
		const r = registry(
			[scrub, { kind: 'nonsense', id: 2, schedule: {} }, { kind: 'rsync', id: 'x' }],
			['scrub', 'bogus'],
		);
		expect(r.tasks).toHaveLength(1);
		expect(r.covered).toEqual(['scrub']);
	});
});

describe('reconcileScheduledTasks', () => {
	test('stores a task once and keeps its pool', () => {
		const db = openMemoryDb();
		reconcileScheduledTasks(db, registry([scrub, rsync]), T0);
		reconcileScheduledTasks(db, registry([scrub, rsync]), T0 + 60);
		const rows = loadScheduledTasks(db, T0);
		expect(rows).toHaveLength(2);
		expect(rows.find(r => r.kind === 'rsync')?.pool).toBe('tank');
	});

	test('a rename retires the old row and opens a new one', () => {
		const db = openMemoryDb();
		reconcileScheduledTasks(db, registry([rsync]), T0);
		reconcileScheduledTasks(db, registry([{ ...rsync, name: 'Mirror documents' }]), T0 + 60);
		const rows = loadScheduledTasks(db, T0);
		expect(rows.map(r => [r.name, r.retiredAt])).toEqual([
			['Mirror docs', T0 + 60],
			['Mirror documents', null],
		]);
	});

	test('a timezone change is a new row: every past match was read in the old one', () => {
		const db = openMemoryDb();
		reconcileScheduledTasks(db, registry([scrub]), T0);
		reconcileScheduledTasks(db, registry([scrub], ['scrub'], 'Europe/Berlin'), T0 + 60);
		expect(loadScheduledTasks(db, T0).map(r => r.timezone)).toEqual(['UTC', 'Europe/Berlin']);
	});

	test('a kind the probe could not read keeps its rows', () => {
		const db = openMemoryDb();
		reconcileScheduledTasks(db, registry([scrub, rsync]), T0);
		reconcileScheduledTasks(db, registry([scrub], ['scrub']), T0 + 60);
		expect(loadScheduledTasks(db, T0).find(r => r.kind === 'rsync')?.retiredAt).toBeNull();
	});

	test('a deleted task is retired, not deleted', () => {
		const db = openMemoryDb();
		reconcileScheduledTasks(db, registry([scrub, rsync]), T0);
		reconcileScheduledTasks(db, registry([scrub]), T0 + 60);
		expect(loadScheduledTasks(db, T0).find(r => r.kind === 'rsync')?.retiredAt).toBe(T0 + 60);
		expect(loadScheduledTasks(db, T0 + 120).map(r => r.kind)).toEqual(['scrub']);
	});

	test('retireAll closes every open row', () => {
		const db = openMemoryDb();
		reconcileScheduledTasks(db, registry([scrub, rsync]), T0);
		retireAllScheduledTasks(db, T0 + 60);
		expect(loadScheduledTasks(db, T0 + 61)).toHaveLength(0);
	});
});
