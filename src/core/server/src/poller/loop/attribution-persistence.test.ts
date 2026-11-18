// Probe answers → fetch*Attributions → selectPrimary → insertWake → read back
// (#58). Each hop has its own unit tests; this is the one that proves a column
// is not dropped between them.

import { describe, expect, test } from 'bun:test';
import { openMemoryDb, insertWake, registerDisk } from '../../db';
import { listAttributions } from '../../db/queries/events';
import { buildAttributions, selectPrimary } from '../attribution';
import type { ProbeClient, ProbeEvent } from '../probe-client';
import type { WakeAttribution } from '../../db';
import {
	fetchFileAttributions,
	fetchJournalAttributions,
	fetchSnapshotAttributions,
	fetchTxgAttributions,
	fetchZfsAttributions,
	type SourceContext,
} from './attribution-sources';
import { wakeStreamPayload } from './util';

const WAKE = new Date('2026-06-09T12:00:00Z');
const WAKE_UNIX = Math.floor(WAKE.getTime() / 1000);
const WINDOW = 60;
const iso = (offsetSec: number) => new Date((WAKE_UNIX + offsetSec) * 1000).toISOString();

const MOUNTS = { '/mnt/tank/media': 'tank/media' };

const fileEvents: ProbeEvent[] = [
	{
		process: 'asyncio_loop',
		pid: 100,
		path: '/mnt/tank/media/a.mkv',
		op: 'write',
		at: iso(-4),
		cgroup_path: '/system.slice/middlewared.service',
	},
];

const probe = {
	eventsQuery: async () => fileEvents,
	zfsActivity: async () => [{ pool: 'tank', kind: 'scrub', at: iso(-30) }],
	zfsTxgs: async () => [{ pool: 'tank', txg: 42, ndirty: 4096, nwritten: 8192, at: iso(-1) }],
	zfsSnapshots: async () => [],
	journalEntries: async () => [{ at: iso(-12), unit: 'cron.service', comm: 'cron', pid: 7, message: 'job ran' }],
} as unknown as ProbeClient;

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function ctx(): SourceContext {
	return {
		probe,
		wakeAt: WAKE,
		windowSeconds: WINDOW,
		pool: 'tank',
		signal: new AbortController().signal,
		log: silent,
		health: { record() {} },
	};
}

async function gather(): Promise<WakeAttribution[]> {
	const c = ctx();
	const [file, zfs, txg, journal, snapshot] = await Promise.all([
		fetchFileAttributions(c, ['/mnt/tank/media'], { highThresholdSeconds: 2, mountTable: MOUNTS }),
		fetchZfsAttributions(c),
		fetchTxgAttributions(c),
		fetchJournalAttributions(c),
		fetchSnapshotAttributions(c),
	]);
	return selectPrimary([...file, ...zfs, ...txg, ...journal, ...snapshot], { wakeAt: WAKE });
}

type Row = Record<string, unknown>;

describe('wake attribution persistence round-trip', () => {
	test('every source survives insertWake and the read path with its provenance', async () => {
		const attrs = await gather();
		expect(attrs.map(a => a.source).sort()).toEqual(['file', 'journal', 'txg', 'zfs']);

		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const { wakeEventId } = insertWake(db, {
			pool: 'tank',
			woken_at: WAKE_UNIX,
			disks: [{ device: '/dev/sda' }],
			attributions: attrs,
		});
		const rows = listAttributions(db, wakeEventId) as Row[];
		expect(rows).toHaveLength(attrs.length);

		const stored = (source: string) => rows.find(r => r.source === source)!;
		const sent = (source: string) => attrs.find(a => a.source === source)!;

		const file = stored('file');
		expect(file).toMatchObject({
			process_name: 'middlewared',
			raw_process_name: 'asyncio_loop',
			enrichment_source: 'knowledge',
			dataset: 'tank/media',
			pool: 'tank',
			write_count: 1,
			confidence: 'medium',
		});
		expect(file.identity_id).not.toBeNull();

		for (const source of ['file', 'txg', 'zfs', 'journal']) {
			const row = stored(source);
			const a = sent(source);
			expect(row.score).toBeCloseTo(a.score!, 10);
			expect(row.score).toBeGreaterThan(0);
			expect(row.first_event_at).toBe(a.first_event_at);
			expect(row.last_event_at).toBe(a.last_event_at);
			expect(row.confidence).toBe(a.confidence);
			expect(row.is_primary).toBe(a.is_primary ? 1 : 0);
		}

		expect(stored('txg').detail).toBe(sent('txg').detail ?? null);
		expect(stored('txg').identity_id).toBeNull();
		expect(stored('journal').raw_process_name ?? null).toBe(sent('journal').raw_process_name ?? null);
	});

	test('exactly one stored row is primary, and it is the one nearest the wake', async () => {
		const attrs = await gather();
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const { wakeEventId } = insertWake(db, {
			pool: 'tank',
			woken_at: WAKE_UNIX,
			disks: [{ device: '/dev/sda' }],
			attributions: attrs,
		});
		const primaries = (listAttributions(db, wakeEventId) as Row[]).filter(r => r.is_primary === 1);
		expect(primaries).toHaveLength(1);
		expect(primaries[0]!.source).toBe('txg');
	});

	test('the stream payload names the primary cause and its source', async () => {
		const attrs = await gather();
		const payload = wakeStreamPayload(1, 'tank', WAKE_UNIX, [], attrs);
		const primary = attrs.find(a => a.is_primary)!;
		expect(payload.waker_process).toBe(primary.process_name);
		expect(payload.attribution_source).toBe('txg');
		expect(payload.attribution_confidence).toBe(primary.confidence);
	});

	test('a file cause carries its resolved identity name into the stream payload', () => {
		const file = fileOnly();
		const payload = wakeStreamPayload(1, 'tank', WAKE_UNIX, [], file);
		expect(payload.waker_process).toBe('middlewared');
		expect(payload.attribution_source).toBe('file');
	});
});

function fileOnly(): WakeAttribution[] {
	return buildAttributions(fileEvents, WAKE, WINDOW, 'tank', { mountTable: MOUNTS });
}
