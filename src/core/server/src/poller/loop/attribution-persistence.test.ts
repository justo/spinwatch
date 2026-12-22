// eBPF capture + context sources → insertWake → read back (#58). Each hop has
// its own unit tests; this is the one that proves a column is not dropped between them.

import { describe, expect, test } from 'bun:test';
import { openMemoryDb, insertWake, registerDisk } from '../../db';
import { getWakeEvent, listAttributions } from '../../db/queries/events';
import { buildCaptureAttribution } from '../attribution/ebpf';
import type { IoCaptureResult, ProbeClient } from '../probe-client';
import type { WakeAttribution } from '../../db';
import {
	fetchJournalAttributions,
	fetchSnapshotAttributions,
	fetchZfsAttributions,
	type SourceContext,
} from './attribution-sources';
import { wakeStreamPayload } from './util';

const WAKE = new Date('2026-06-09T12:00:00Z');
const WAKE_UNIX = Math.floor(WAKE.getTime() / 1000);
const WINDOW = 60;
const ms = (offsetSec: number) => (WAKE_UNIX + offsetSec) * 1000;
const iso = (offsetSec: number) => new Date(ms(offsetSec)).toISOString();

// middlewared's read miss and the flush rsync wrote land in the same millisecond, so they tie.
const feed: IoCaptureResult = {
	rows: [
		{
			kind: 'disk_read',
			pool: 'tank',
			dataset: 'tank/media',
			first_ms: ms(-4),
			last_ms: ms(-4),
			proc: { pid: 100, start: '50', comm: 'asyncio_loop', cgroup_path: '/system.slice/middlewared.service' },
		},
		{ kind: 'txg_sync', pool: 'tank', txg: 42, first_ms: ms(-4), last_ms: ms(-4), mono_us: 5_000_000 },
		{
			kind: 'txg_writer',
			pool: 'tank',
			dataset: 'tank/media',
			txg: 42,
			verified: true,
			first_ms: ms(-8),
			last_ms: ms(-6),
			proc: { pid: 200, start: '60', comm: 'rsync', cmdline: 'rsync -a /mnt/tank/media /mnt/pool2/b' },
		},
	],
	next_seq: 1,
	dropped: 0,
	from_ms: ms(-30),
	through_ms: ms(0),
	gaps: [],
};
const outcomes = {
	pool: 'tank',
	written: [{ pool: 'tank', txg: 42, ndirty: 4096, nwritten: 8192, at: iso(1) }],
	idle: [],
};

const probe = {
	zfsActivity: async () => [{ pool: 'tank', kind: 'scrub', at: iso(-30) }],
	zfsSnapshots: async () => [],
	journalEntries: async () => [{ at: iso(-1), unit: 'cron.service', comm: 'cron', pid: 7, message: 'job ran' }],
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
	const capture = buildCaptureAttribution(feed, 'tank', { from: ms(-20), to: ms(0) }, outcomes, true, false);
	expect(capture.status).toBe('confirmed');
	const c = ctx();
	const context = await Promise.all([
		fetchZfsAttributions(c),
		fetchJournalAttributions(c),
		fetchSnapshotAttributions(c),
	]);
	return [...capture.attrs, ...context.flat()];
}

type Row = Record<string, unknown>;

async function stored() {
	const attrs = await gather();
	const db = openMemoryDb();
	registerDisk(db, { device: '/dev/sda', pool: 'tank' });
	const { wakeEventId } = insertWake(db, {
		pool: 'tank',
		woken_at: WAKE_UNIX,
		disks: [{ device: '/dev/sda' }],
		attributions: attrs,
		attributionStatus: 'confirmed',
	});
	return { attrs, db, wakeEventId, rows: listAttributions(db, wakeEventId) as Row[] };
}

describe('wake attribution persistence round-trip', () => {
	test('every source survives insertWake and the read path with its provenance', async () => {
		const { attrs, rows } = await stored();
		expect(attrs.map(a => a.source).sort()).toEqual(['disk_read', 'journal', 'txg', 'txg_writer', 'zfs']);
		expect(rows).toHaveLength(attrs.length);

		const row = (source: string) => rows.find(r => r.source === source)!;
		const sent = (source: string) => attrs.find(a => a.source === source)!;

		expect(row('disk_read')).toMatchObject({
			process_name: 'middlewared',
			raw_process_name: 'asyncio_loop',
			enrichment_source: 'knowledge',
			dataset: 'tank/media',
			pool: 'tank',
			read_count: 1,
			confidence: 'medium',
		});
		expect(row('disk_read').identity_id).not.toBeNull();
		expect(row('txg_writer')).toMatchObject({ process_name: 'rsync', dataset: 'tank/media', write_count: 1 });

		for (const source of ['disk_read', 'txg_writer', 'txg', 'zfs', 'journal']) {
			const a = sent(source);
			expect(row(source)).toMatchObject({
				first_event_at: a.first_event_at,
				last_event_at: a.last_event_at,
				confidence: a.confidence,
				is_primary: a.is_primary ? 1 : 0,
				relation: a.relation ?? null,
			});
		}

		expect(row('txg').detail).toBe(sent('txg').detail ?? null);
		expect(row('txg').identity_id).toBeNull();
		expect(row('journal').raw_process_name ?? null).toBe(sent('journal').raw_process_name ?? null);
	});

	test('the read miss is primary, the tied writer and its flush are marked', async () => {
		const { rows } = await stored();
		const marks = Object.fromEntries(rows.map(r => [r.source, [r.is_primary, r.relation]]));
		expect(marks).toEqual({
			disk_read: [1, null],
			txg_writer: [0, 'tie'],
			txg: [0, 'flush'],
			zfs: [0, null],
			journal: [0, null],
		});
	});

	test('the events list names the primary and the cause it ties with', async () => {
		const { db, wakeEventId, rows } = await stored();
		const event = getWakeEvent(db, wakeEventId) as Row;
		const writer = rows.find(r => r.source === 'txg_writer')!;
		expect(event).toMatchObject({ waker_process: 'middlewared', attribution_source: 'disk_read' });
		expect(event.identity_id).not.toBeNull();
		expect(event.waker_ties).toEqual([
			{ process_name: 'rsync', source: 'txg_writer', identity_id: writer.identity_id },
		]);
	});

	test('the stream payload carries the same primary and ties as the events list', async () => {
		const { attrs, db, wakeEventId } = await stored();
		const event = getWakeEvent(db, wakeEventId) as Row;
		const payload = wakeStreamPayload(1, 'tank', WAKE_UNIX, [], attrs, 'confirmed');
		expect(event).toMatchObject({
			waker_process: payload.waker_process,
			attribution_source: payload.attribution_source,
			attribution_confidence: payload.attribution_confidence,
		});
		// The live payload is sent before identities resolve, so it names ties without an identity id.
		const named = (ties: unknown) => (ties as Row[]).map(({ identity_id: _, ...t }) => t);
		expect(named(event.waker_ties)).toEqual(named(payload.waker_ties));
	});
});
