import { afterEach, beforeEach, expect, test } from 'bun:test';
import { openMemoryDb, registerDisk } from '../index';
import { getCaptureCoverage, stampCaptureStatus } from './captureCoverage';
import { captureCoverage, recordCaptureDrain, spanSeconds } from './captureSpans';
import { upsertConfig } from './config';
import { setPoolMonitored } from './poolMonitoring';
import { recordPowerPoll } from './powerPolls';
import { stampProbeContact } from './probeSensors';

let db: ReturnType<typeof openMemoryDb>;
const now = 1_800_000_000;
beforeEach(() => {
	db = openMemoryDb();
	for (const at of [now - 7_200, now]) {
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' }, at);
		registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'SERIAL456' }, at);
	}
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

test('an exported pool is left out once the probe stops reporting its drives, and returns with them', () => {
	const pools = (at: number) => getCaptureCoverage(db, at).pools.map(p => p.pool);
	const later = now + 600;
	registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' }, later);
	stampProbeContact(db, later, undefined);
	recordPowerPoll(db, now, 60);
	expect(pools(later)).toEqual(['pool2', 'tank']);
	recordPowerPoll(db, later, 60);
	expect(pools(later)).toEqual(['tank']);
	// However long ago that read was, the pool stays gone and the others stay.
	expect(pools(later + 7_200)).toEqual(['tank']);
	registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'SERIAL456' }, later);
	expect(pools(later)).toEqual(['pool2', 'tank']);
});

const tankCoverage = () => getCaptureCoverage(db, now).pools.find(p => p.pool === 'tank')!;
const ebpf = (enhanced?: { state: 'off' | 'on'; since_ms: number }, sampledAt = now) =>
	stampCaptureStatus(
		db,
		{
			capture: { state: 'active', verdict: 'ok' },
			...(enhanced && { enhanced_tracing: { requested: enhanced.state === 'on', ...enhanced } }),
		},
		sampledAt,
	);

test('a stream that stopped is not covered and counts the time since as a gap', () => {
	ebpf(undefined, now - 700);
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

test('a writer stall counts from the current writer activation', () => {
	recordCaptureDrain(db, ['tank'], now - 3_600, now - 1_800, []);
	recordCaptureDrain(db, ['tank'], now - 1_800, now - 5, [
		{ from_ms: ms(now - 1_800), to_ms: ms(now - 5), stream: 'txg_writers', reason: 'inactive' },
	]);
	ebpf({ state: 'off', since_ms: ms(now - 1_800) }, now - 1_800);
	expect(tankCoverage().streams.writers).toEqual({ covered: false, gap_seconds: 0 });
	ebpf({ state: 'on', since_ms: ms(now - 600) }, now - 600);
	ebpf({ state: 'on', since_ms: ms(now - 600) });
	expect(tankCoverage().streams.writers).toEqual({ covered: false, gap_seconds: 600 });
	expect(tankCoverage().streams.activity).toEqual({ covered: true, gap_seconds: 0 });
});

test('a shutdown and a new startup leave watched time honest without creating loss', () => {
	const sessions = db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at, ended_at) VALUES (?, ?, ?)');
	sessions.run(now - 1_800, now - 900, now - 900);
	sessions.run(now - 600, now, null);
	stampCaptureStatus(db, { capture: { state: 'active', since_ms: ms(now - 510) } }, now);
	recordCaptureDrain(db, ['tank'], now - 1_800, now - 900, []);
	recordCaptureDrain(db, ['tank'], now - 500, now - 5, []);
	expect(tankCoverage().streams.reads).toEqual({ covered: true, gap_seconds: 0 });
	expect(spanSeconds(captureCoverage(db, 'tank', { from: now - 3_600, to: now }).reads)).toBe(1_395);
});

test('a new core session waits for its own coverage even when old spans are still fresh', () => {
	db.run('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)', [now - 15, now]);
	stampCaptureStatus(db, { capture: { state: 'active', since_ms: ms(now - 3_600) } }, now);
	recordCaptureDrain(db, ['tank'], now - 900, now - 20, []);
	expect(tankCoverage().streams.activity).toEqual({ covered: false, gap_seconds: 0, starting: true });

	recordCaptureDrain(db, ['tank'], now - 8, now - 1, []);
	expect(tankCoverage().streams.activity).toEqual({ covered: true, gap_seconds: 0 });
});

test('the first observation of a new probe activation gives it time to start draining', () => {
	const info = { capture: { state: 'active', since_ms: ms(now - 101) } } as const;
	stampCaptureStatus(db, info, now);
	recordCaptureDrain(db, ['tank'], now - 900, now - 125, []);
	expect(tankCoverage().streams.reads).toEqual({ covered: false, gap_seconds: 0, starting: true });
	expect(getCaptureCoverage(db, now + 75).pools.find(p => p.pool === 'tank')!.streams.reads.gap_seconds).toBe(0);

	stampProbeContact(db, now + 75, undefined);
	stampCaptureStatus(db, info, now + 75);
	const later = getCaptureCoverage(db, now + 75).pools.find(p => p.pool === 'tank')!;
	expect(later.streams.reads).toEqual({ covered: false, gap_seconds: 75 });
});

test('resuming continuous recording does not flag the time the operator turned it off', () => {
	db.run("UPDATE config SET value = 'true', updated_at = ? WHERE key = 'continuous_attribution_enabled'", [now - 15]);
	stampCaptureStatus(db, { capture: { state: 'active', since_ms: ms(now - 3_600) } }, now);
	recordCaptureDrain(db, ['tank'], now - 900, now - 300, []);
	expect(tankCoverage().streams.activity).toEqual({ covered: false, gap_seconds: 0, starting: true });

	recordCaptureDrain(db, ['tank'], now - 8, now - 1, []);
	expect(tankCoverage().streams.activity).toEqual({ covered: true, gap_seconds: 0 });
});

test('a real reported loss survives a restart without including the restart time', () => {
	recordCaptureDrain(db, ['tank'], now - 3_600, now - 1_200, [
		{ from_ms: ms(now - 1_260), to_ms: ms(now - 1_201), stream: 'disk_reads' },
	]);
	recordCaptureDrain(db, ['tank'], now - 600, now - 5, []);
	expect(tankCoverage().streams.reads).toEqual({ covered: true, gap_seconds: 60 });
	expect(tankCoverage().streams.activity.gap_seconds).toBe(0);
});

test('a re-enabled pool starts waiting at the time it was enabled', () => {
	ebpf(undefined, now - 2 * 86_400);
	ebpf();
	recordCaptureDrain(db, ['tank'], now - 2 * 86_400, now - 86_400, []);
	setPoolMonitored(db, 'tank', false, now - 86_400);
	setPoolMonitored(db, 'tank', true, now - 5);
	expect(tankCoverage().streams.activity).toEqual({ covered: false, gap_seconds: 0, starting: true });
});

test('a re-enabled pool can wait for a long /drives poll before warning', () => {
	upsertConfig(db, { poll_interval_seconds: '120' });
	ebpf(undefined, now - 500);
	ebpf();
	setPoolMonitored(db, 'tank', false, now - 400);
	setPoolMonitored(db, 'tank', true, now - 115);
	expect(tankCoverage().streams.reads).toEqual({ covered: false, gap_seconds: 0, starting: true });
});

test('a backward clock reset adopts the earlier feed epoch and its new coverage', () => {
	stampCaptureStatus(db, { capture: { state: 'active', since_ms: ms(now - 120), generation: 'old-feed' } }, now + 150);
	recordCaptureDrain(db, ['tank'], now - 900, now + 120, [], { generation: 'old-feed' });
	stampCaptureStatus(db, { capture: { state: 'active', since_ms: ms(now - 30), generation: 'new-feed' } }, now - 10);
	expect(tankCoverage().streams.reads).toEqual({ covered: false, gap_seconds: 0, starting: true });
	recordCaptureDrain(db, ['tank'], now - 10, now - 5, [], { generation: 'new-feed' });
	expect(tankCoverage().streams.reads).toEqual({ covered: true, gap_seconds: 0 });
});

test('confirmed writer loss stays in the window after writer tracing resumes', () => {
	recordCaptureDrain(db, ['tank'], now - 3_600, now - 1_200, [
		{ from_ms: ms(now - 1_260), to_ms: ms(now - 1_201), stream: 'txg_writers' },
	]);
	ebpf({ state: 'on', since_ms: ms(now - 600) });
	recordCaptureDrain(db, ['tank'], now - 590, now - 5, []);
	expect(tankCoverage().streams.writers).toEqual({ covered: true, gap_seconds: 60 });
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
		active_observed_at: now,
		verdict: 'partial',
		missing_hooks: ['mmap_write'],
	});
	stampCaptureStatus(db, {});
	expect(getCaptureCoverage(db, now).status).toBeNull();
});
