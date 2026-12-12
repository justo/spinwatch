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

const tankCoverage = () => getCaptureCoverage(db, now).pools.find(p => p.pool === 'tank')!;
const ebpf = (enhanced?: { state: 'off' | 'on'; since_ms: number }) =>
	stampCaptureStatus(db, {
		capture: { state: 'active', verdict: 'ok' },
		...(enhanced && { enhanced_tracing: { requested: enhanced.state === 'on', ...enhanced } }),
	});

test('a stream that stopped is not covered and counts the time since as a gap', () => {
	ebpf();
	recordCaptureDrain(db, ['tank'], now - 3_600, now - 600, []);
	expect(tankCoverage().streams.activity).toEqual({ covered: false, gap_seconds: 600 });
});

test('once capture is unavailable, or with the probe silent, the time since the last span is not a gap', () => {
	recordCaptureDrain(db, ['tank'], now - 3_600, now - 600, []);
	expect(tankCoverage().streams.activity).toEqual({ covered: false, gap_seconds: 0 });
	stampCaptureStatus(db, { capture: { state: 'unavailable', verdict: 'failed', reason: 'example' } });
	expect(tankCoverage().streams.activity).toEqual({ covered: false, gap_seconds: 0 });
});

test('writer gaps count only while writer tracing is on, and only since it turned on', () => {
	recordCaptureDrain(db, ['tank'], now - 3_600, now - 1_800, []);
	recordCaptureDrain(db, ['tank'], now - 1_800, now - 5, [
		{ from_ms: ms(now - 1_800), to_ms: ms(now - 5), stream: 'txg_writers', reason: 'inactive' },
	]);
	ebpf({ state: 'off', since_ms: ms(now - 1_800) });
	expect(tankCoverage().streams.writers).toEqual({ covered: false, gap_seconds: 0 });
	ebpf({ state: 'on', since_ms: ms(now - 600) });
	expect(tankCoverage().streams.writers).toEqual({ covered: false, gap_seconds: 600 });
	expect(tankCoverage().streams.activity).toEqual({ covered: true, gap_seconds: 0 });
});

test('leaves out pools switched off in Settings', () => {
	setPoolMonitored(db, 'pool2', false, now - 60);
	expect(getCaptureCoverage(db, now).pools.map(p => p.pool)).toEqual(['tank']);
});

test('marks a pool the last /pools snapshot says holds zvols (#677)', () => {
	upsertConfig(db, {
		pool_status: JSON.stringify({
			tank: { health: 'ONLINE', has_zvols: true },
			pool2: { health: 'ONLINE', has_zvols: false },
		}),
	});
	expect(getCaptureCoverage(db, now).pools.map(p => [p.pool, p.has_zvols])).toEqual([
		['pool2', undefined],
		['tank', true],
	]);
});

test('says when coverage is not being recorded', () => {
	upsertConfig(db, { continuous_attribution_enabled: 'false' });
	expect(getCaptureCoverage(db, now).recording).toBe(false);
});

test('serves the probe capture status only while the probe is in contact', () => {
	stampCaptureStatus(
		db,
		{
			capture: {
				state: 'unavailable',
				since_ms: ms(now - 30) + 999,
				verdict: 'failed',
				reason: 'attach: example failure',
			},
			enhanced_tracing: { requested: false, state: 'unsupported', since_ms: 0 },
		},
		now - 2,
	);
	expect(getCaptureCoverage(db, now).status).toEqual({
		state: 'unavailable',
		state_since: now - 30,
		sampled_at: now - 2,
		verdict: 'failed',
		reason: 'attach: example failure',
		missing_hooks: [],
		writer_tracing: 'unsupported',
	});
	expect(getCaptureCoverage(db, now + 3_600).status).toBeNull();
});

test('drops the stamp when the probe stops reporting capture', () => {
	stampCaptureStatus(db, { capture: { state: 'active', verdict: 'partial', missing_hooks: ['mmap_write'] } }, now);
	expect(getCaptureCoverage(db, now).status).toEqual({
		state: 'active',
		sampled_at: now,
		verdict: 'partial',
		missing_hooks: ['mmap_write'],
	});
	stampCaptureStatus(db, {});
	expect(getCaptureCoverage(db, now).status).toBeNull();
});
