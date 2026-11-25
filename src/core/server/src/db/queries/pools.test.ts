import { describe, test, expect } from 'bun:test';
import { openMemoryDb } from '../index';
import { listPoolStatus } from './pools';

function withStatus(value: string) {
	const db = openMemoryDb();
	db.prepare("INSERT INTO config (key, value, updated_at) VALUES ('pool_status', ?, unixepoch())").run(value);
	return db;
}

describe('listPoolStatus', () => {
	test('reads the poll loop snapshot', () => {
		const db = withStatus(
			JSON.stringify({
				tank: {
					health: 'DEGRADED',
					status_text: 'One or more devices are faulted.',
					errors_text: 'No known data errors',
				},
			}),
		);
		expect(listPoolStatus(db)).toEqual([
			{
				name: 'tank',
				health: 'DEGRADED',
				status_text: 'One or more devices are faulted.',
				errors_text: 'No known data errors',
				unmonitored_ssds: [],
			},
		]);
	});

	// A fresh install has no snapshot until the probe answers. That is a normal
	// state, not an error, and must not fail the page that asks.
	test('is empty when the probe has not answered yet', () => {
		expect(listPoolStatus(openMemoryDb())).toEqual([]);
	});

	test('is empty rather than throwing on malformed json', () => {
		expect(listPoolStatus(withStatus('not json'))).toEqual([]);
	});

	// A probe predating #209 sends no status/errors prose. The pool still has a
	// health string worth reporting.
	test('fills missing prose with empty strings', () => {
		const got = listPoolStatus(withStatus(JSON.stringify({ tank: { health: 'ONLINE' } })));
		expect(got).toEqual([{ name: 'tank', health: 'ONLINE', status_text: '', errors_text: '', unmonitored_ssds: [] }]);
	});

	test('sorts by name so the response is stable', () => {
		const db = withStatus(JSON.stringify({ tank: { health: 'ONLINE' }, backup: { health: 'ONLINE' } }));
		expect(listPoolStatus(db).map(p => p.name)).toEqual(['backup', 'tank']);
	});

	test('counts SSD members by role, never a leaf whose spin is unknown', () => {
		const leaf = (device: string, cls: string, rotational?: boolean) => ({
			device,
			state: 'ONLINE',
			class: cls,
			rotational,
		});
		const db = withStatus(
			JSON.stringify({
				tank: {
					health: 'ONLINE',
					vdevs: [
						leaf('/dev/sda1', 'data', true),
						leaf('/dev/nvme0n1p1', 'cache', false),
						leaf('/dev/nvme1n1p1', 'dedup', false),
						leaf('/dev/nvme2n1p1', 'dedup', false),
						leaf('/dev/sdq1', 'log'),
					],
				},
			}),
		);
		expect(listPoolStatus(db)[0]!.unmonitored_ssds).toEqual([
			{ class: 'cache', count: 1 },
			{ class: 'dedup', count: 2 },
		]);
	});

	test('counts a partitioned SSD once per role', () => {
		const leaf = (device: string, cls: string) => ({ device, state: 'ONLINE', class: cls, rotational: false });
		const db = withStatus(
			JSON.stringify({
				tank: {
					health: 'ONLINE',
					vdevs: [leaf('/dev/nvme0n1p1', 'special'), leaf('/dev/nvme0n1p2', 'special'), leaf('/dev/nvme0n1p3', 'log')],
				},
			}),
		);
		expect(listPoolStatus(db)[0]!.unmonitored_ssds).toEqual([
			{ class: 'special', count: 1 },
			{ class: 'log', count: 1 },
		]);
	});
});
