import { afterEach, beforeEach, expect, test } from 'bun:test';
import { openMemoryDb, registerDisk } from '../index';
import { getCaptureCoverage, stampCaptureStatus } from './captureCoverage';
import { recordCaptureDrain } from './captureSpans';
import { upsertConfig } from './config';
import { setPoolMonitored } from './poolMonitoring';
import { stampProbeContact } from './probeSensors';

let db: ReturnType<typeof openMemoryDb>;
const now = 1_800_000_000;
beforeEach(() => {
	db = openMemoryDb();
	registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' }, now - 7_200);
	registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'SERIAL456' }, now - 7_200);
	stampProbeContact(db, now, undefined);
});
afterEach(() => db.close());

const ms = (s: number) => s * 1000;

test('reports each monitored pool and stream as covered now, with gap time since it was first covered', () => {
	recordCaptureDrain(db, ['tank', 'pool2'], now - 3_600, now - 5, [
		{ from_ms: ms(now - 1_800), to_ms: ms(now - 1_741), stream: 'disk_reads', pool: 'tank' },
		{ from_ms: ms(now - 3_600), to_ms: ms(now), stream: 'txg_writers', reason: 'inactive' },
	]);
	const coverage = getCaptureCoverage(db, now);
	expect(coverage.recording).toBe(true);
	expect(coverage.pools).toEqual([
		{
			pool: 'pool2',
			streams: {
				activity: { covered: true, gap_seconds: 0 },
				reads: { covered: true, gap_seconds: 0 },
				writers: { covered: false, gap_seconds: 0 },
			},
		},
		{
			pool: 'tank',
			streams: {
				activity: { covered: true, gap_seconds: 0 },
				reads: { covered: true, gap_seconds: 60 },
				writers: { covered: false, gap_seconds: 0 },
			},
		},
	]);
});

test('a stream that stopped is not covered and counts the time since as a gap', () => {
	recordCaptureDrain(db, ['tank'], now - 3_600, now - 600, []);
	const tank = getCaptureCoverage(db, now).pools.find(p => p.pool === 'tank');
	expect(tank?.streams.activity).toEqual({ covered: false, gap_seconds: 600 });
});

test('leaves out pools switched off in Settings', () => {
	setPoolMonitored(db, 'pool2', false, now - 60);
	expect(getCaptureCoverage(db, now).pools.map(p => p.pool)).toEqual(['tank']);
});

test('says when coverage is not being recorded', () => {
	upsertConfig(db, { continuous_attribution_enabled: 'false' });
	expect(getCaptureCoverage(db, now).recording).toBe(false);
});

test('serves the probe capture status only while the probe is in contact', () => {
	stampCaptureStatus(db, {
		capture: { backend: 'fanotify', verdict: 'failed', reason: 'attach: example failure' },
		enhanced_tracing: { requested: false, state: 'unsupported', since_ms: 0 },
	});
	expect(getCaptureCoverage(db, now).status).toEqual({
		backend: 'fanotify',
		verdict: 'failed',
		reason: 'attach: example failure',
		missing_hooks: [],
		writer_tracing: 'unsupported',
	});
	expect(getCaptureCoverage(db, now + 3_600).status).toBeNull();
});

test('drops the stamp when the probe stops reporting capture', () => {
	stampCaptureStatus(db, { capture: { backend: 'ebpf', verdict: 'partial', missing_hooks: ['mmap_write'] } });
	expect(getCaptureCoverage(db, now).status).toEqual({
		backend: 'ebpf',
		verdict: 'partial',
		missing_hooks: ['mmap_write'],
	});
	stampCaptureStatus(db, {});
	expect(getCaptureCoverage(db, now).status).toBeNull();
});
