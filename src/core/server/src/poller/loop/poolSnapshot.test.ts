import { describe, expect, test } from 'bun:test';
import { mergePoolSnapshot } from './poolSnapshot';

describe('mergePoolSnapshot', () => {
	const previousHealth = JSON.stringify({ tank: 'DEGRADED', pool2: 'ONLINE' });
	const previousStatus = JSON.stringify({
		tank: { health: 'DEGRADED', status_text: 'One or more devices has been removed', errors_text: '', vdevs: [] },
	});

	test('an unreadable pool keeps its last state, so its alert stands', () => {
		const snap = mergePoolSnapshot(
			[
				{ name: 'tank', health: 'UNKNOWN', unreadable: true },
				{ name: 'pool2', health: 'ONLINE', vdevs: [] },
			],
			previousHealth,
			previousStatus,
		);
		expect(snap.health).toEqual({ tank: 'DEGRADED', pool2: 'ONLINE' });
		expect(snap.status.tank?.status_text).toBe('One or more devices has been removed');
		expect(snap.readable.map(p => p.name)).toEqual(['pool2']);
	});

	test('an unreadable pool never read before stays out rather than reading UNKNOWN', () => {
		const snap = mergePoolSnapshot([{ name: 'new', health: 'UNKNOWN', unreadable: true }], null, null);
		expect(snap.health).toEqual({});
		expect(snap.status).toEqual({});
		expect(snap.readable).toEqual([]);
	});

	test('a pool the probe no longer lists is dropped', () => {
		const snap = mergePoolSnapshot([{ name: 'pool2', health: 'ONLINE' }], previousHealth, previousStatus);
		expect(Object.keys(snap.health)).toEqual(['pool2']);
	});

	test('a corrupt previous stamp is ignored', () => {
		const snap = mergePoolSnapshot([{ name: 'tank', health: 'UNKNOWN', unreadable: true }], '{not json', 'null');
		expect(snap.health).toEqual({});
	});
});
