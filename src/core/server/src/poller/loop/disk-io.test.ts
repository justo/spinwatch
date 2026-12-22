import { describe, test, expect } from 'bun:test';
import {
	classifyPlatter,
	fetchWakeDiskIo,
	kernelName,
	readDiskStatsWindow,
	type WakeDiskIo,
	zeroReadWindow,
} from './disk-io';
import type { DiskStatsWindow, ProbeClient } from '../probe-client';

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function window(device: string, delta: Partial<DiskStatsWindow['delta']>): DiskStatsWindow {
	return {
		device,
		from: '2026-09-18T03:00:00Z',
		to: '2026-09-18T03:01:00Z',
		delta: {
			reads_completed: 0,
			sectors_read: 0,
			writes_completed: 0,
			sectors_written: 0,
			io_ticks: 0,
			reset: false,
			...delta,
		},
	};
}

function probeReturning(windows: DiskStatsWindow[] | Error): ProbeClient {
	return {
		diskStats: async () => {
			if (windows instanceof Error) throw windows;
			return windows;
		},
	} as unknown as ProbeClient;
}

function io(partial: Partial<WakeDiskIo>): WakeDiskIo {
	return {
		reads: 0,
		writes: 0,
		sectors_read: 0,
		sectors_written: 0,
		io_ticks: 0,
		reset: false,
		from: 1_789_700_400,
		to: 1_789_700_460,
		sampleWindow: { from: 1_789_700_400_000, to: 1_789_700_460_000 },
		...partial,
	};
}

describe('kernelName', () => {
	test('takes the kernel name off a device path', () => {
		expect(kernelName('/dev/sdd')).toBe('sdd');
		expect(kernelName('/dev/nvme0n1')).toBe('nvme0n1');
	});

	test('resolves nothing for a by-id path', () => {
		expect(kernelName('/dev/disk/by-id/ata-FAKEMODEL_SERIAL123')).toBe('');
	});
});

test('the zero-read window keeps milliseconds and requires every member to be sampled', () => {
	const from = '2026-09-18T03:00:00.250Z';
	const to = '2026-09-18T03:00:03.600Z';
	const measured = readDiskStatsWindow({ ...window('sda', {}), from, to });
	expect(zeroReadWindow([measured, io({})])).toEqual({ from: Date.parse(from), to: Date.parse(to) });
	for (const missing of [null, io({ reset: true }), io({ reads: 1 }), io({ sectors_read: 1 })]) {
		expect(zeroReadWindow([measured, missing])).toBeUndefined();
	}
});

describe('fetchWakeDiskIo', () => {
	test('maps each device window onto a stored delta', async () => {
		const result = await fetchWakeDiskIo({
			probe: probeReturning([window('sdc', { reads_completed: 12, sectors_read: 400, io_ticks: 90 })]),
			wakeAt: new Date('2026-09-18T03:00:30Z'),
			windowSeconds: 30,
			signal: new AbortController().signal,
			log: silent,
		});

		expect(result.get('sdc')).toEqual(
			io({ reads: 12, sectors_read: 400, io_ticks: 90, from: 1_789_700_400, to: 1_789_700_460 }),
		);
	});

	test('degrades to no evidence when the probe cannot answer', async () => {
		const result = await fetchWakeDiskIo({
			probe: probeReturning(new Error('socket closed')),
			wakeAt: new Date('2026-09-18T03:00:30Z'),
			windowSeconds: 30,
			signal: new AbortController().signal,
			log: silent,
		});
		expect(result.size).toBe(0);
	});
});

describe('classifyPlatter', () => {
	test('a measured zero is idle, and a missing sample is not', () => {
		expect(classifyPlatter([io({})])).toBe('idle');
		expect(classifyPlatter([null])).toBe('unknown');
		expect(classifyPlatter([])).toBe('unknown');
	});

	test('a reset delta is unknown, never idle', () => {
		expect(classifyPlatter([io({ reset: true })])).toBe('unknown');
	});

	test('splits read from write, and calls both mixed', () => {
		expect(classifyPlatter([io({ reads: 4 })])).toBe('read');
		expect(classifyPlatter([io({ writes: 7 })])).toBe('write');
		expect(classifyPlatter([io({ reads: 4, writes: 7 })])).toBe('mixed');
	});

	test('sectors alone still count as work', () => {
		expect(classifyPlatter([io({ sectors_written: 8 })])).toBe('write');
	});

	test('aggregates the drives that woke together, ignoring the unsampled ones', () => {
		expect(classifyPlatter([io({ reads: 3 }), null, io({})])).toBe('read');
	});
});
