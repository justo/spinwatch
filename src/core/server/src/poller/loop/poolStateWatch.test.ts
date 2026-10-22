import { describe, test, expect } from 'bun:test';
import { createPoolStateWatch } from './poolStateWatch';
import type { PoolHealth, Vdev } from '../probe-client';

function leaf(device: string, state: string, cksum = 0): Vdev {
	return { device, state, read: 0, write: 0, cksum };
}

function pool(health: string, ...vdevs: Vdev[]): PoolHealth {
	return { name: 'tank', health, vdevs };
}

describe('createPoolStateWatch', () => {
	test('fires when a member changes state, not on the first sight', () => {
		let calls = 0;
		const watch = createPoolStateWatch(() => calls++);
		watch([pool('ONLINE', leaf('/dev/sda1', 'ONLINE'), leaf('/dev/sdb1', 'ONLINE'))]);
		expect(calls).toBe(0);
		watch([pool('DEGRADED', leaf('/dev/sda1', 'OFFLINE'), leaf('/dev/sdb1', 'ONLINE'))]);
		expect(calls).toBe(1);
		watch([pool('DEGRADED', leaf('/dev/sda1', 'OFFLINE'), leaf('/dev/sdb1', 'ONLINE'))]);
		expect(calls).toBe(1);
	});

	test('ignores climbing error counters and reordering', () => {
		let calls = 0;
		const watch = createPoolStateWatch(() => calls++);
		watch([pool('ONLINE', leaf('/dev/sda1', 'ONLINE', 1), leaf('/dev/sdb1', 'ONLINE'))]);
		watch([pool('ONLINE', leaf('/dev/sdb1', 'ONLINE'), leaf('/dev/sda1', 'ONLINE', 900))]);
		expect(calls).toBe(0);
	});

	test('a pool disappearing is a change', () => {
		let calls = 0;
		const watch = createPoolStateWatch(() => calls++);
		watch([pool('ONLINE', leaf('/dev/sda1', 'ONLINE'))]);
		watch([]);
		expect(calls).toBe(1);
	});
});
