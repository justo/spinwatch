import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk } from '../../db';
import { classifyPlatter, fetchWakeDiskIo, kernelName, samplePlatter, type WakeDiskIo } from './disk-io';
import type { DiskStatsWindow, ProbeClient } from '../probe-client';

const silent = { info() {}, warn() {}, error() {} };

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

describe('samplePlatter', () => {
	const NOW = new Date('2026-09-18T03:01:00Z');
	const AT = Math.floor(NOW.getTime() / 1000);

	function spans(db: ReturnType<typeof openMemoryDb>) {
		return db.prepare('SELECT disk_id, kind, started_at, ended_at FROM platter_spans ORDER BY id').all();
	}

	test('records each drive as busy or quiet over the bracketing samples, and advances', async () => {
		const db = openMemoryDb();
		const sda = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL1' });
		const sdb = registerDisk(db, { device: '/dev/sdb', pool: 'tank', serial: 'SERIAL2' });
		const next = await samplePlatter({
			probe: probeReturning([window('sda', { writes_completed: 3 }), window('sdb', {})]),
			db,
			devices: ['/dev/sda', '/dev/sdb'],
			now: NOW,
			since: null,
			defaultWindowSeconds: 30,
			signal: new AbortController().signal,
			log: silent,
		});
		expect(next).toBe(AT);
		expect(spans(db)).toEqual([
			{ disk_id: sda, kind: 'busy', started_at: AT - 60, ended_at: AT },
			{ disk_id: sdb, kind: 'quiet', started_at: AT - 60, ended_at: AT },
		]);
	});

	test('a reset delta and a failed query record nothing', async () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL1' });
		const base = {
			db,
			devices: ['/dev/sda'],
			now: NOW,
			since: 100,
			defaultWindowSeconds: 30,
			signal: new AbortController().signal,
			log: silent,
		};
		expect(await samplePlatter({ ...base, probe: probeReturning([window('sda', { reset: true })]) })).toBe(100);
		expect(await samplePlatter({ ...base, probe: probeReturning(new Error('down')) })).toBe(100);
		expect(spans(db)).toEqual([]);
	});
});
