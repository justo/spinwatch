// Probe answers → fetch*Attributions → selectPrimary → insertWake → read back
// (#58). Each hop has its own unit tests; this is the one that proves a column
// is not dropped between them.

import { describe, expect, test } from 'bun:test';
import { openMemoryDb, insertWake, registerDisk } from '../../db';
import { getWakeEvent, listAttributions } from '../../db/queries/events';
import { selectPrimary } from '../attribution';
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

// middlewared's write at -4 is committed by the txg sampled at -1, so it takes
// that proximity; cron logging at -1 cannot be told apart from it.
async function stored() {
	const attrs = await gather();
	const db = openMemoryDb();
	registerDisk(db, { device: '/dev/sda', pool: 'tank' });
	const { wakeEventId } = insertWake(db, {
		pool: 'tank',
		woken_at: WAKE_UNIX,
		disks: [{ device: '/dev/sda' }],
		attributions: attrs,
	});
	return { attrs, db, wakeEventId, rows: listAttributions(db, wakeEventId) as Row[] };
}

describe('wake attribution persistence round-trip', () => {
	test('every source survives insertWake and the read path with its provenance', async () => {
		const { attrs, rows } = await stored();
		expect(attrs.map(a => a.source).sort()).toEqual(['file', 'journal', 'txg', 'zfs']);
		expect(rows).toHaveLength(attrs.length);

		const row = (source: string) => rows.find(r => r.source === source)!;
		const sent = (source: string) => attrs.find(a => a.source === source)!;

		expect(row('file')).toMatchObject({
			process_name: 'middlewared',
			raw_process_name: 'asyncio_loop',
			enrichment_source: 'knowledge',
			dataset: 'tank/media',
			pool: 'tank',
			write_seconds: 1,
			confidence: 'medium',
		});
		expect(row('file').identity_id).not.toBeNull();
		expect(row('file').score).toBeCloseTo(sent('file').score!, 10);

		for (const source of ['file', 'txg', 'zfs', 'journal']) {
			const a = sent(source);
			expect(row(source)).toMatchObject({
				first_event_at: a.first_event_at,
				last_event_at: a.last_event_at,
				confidence: a.confidence,
				is_primary: a.is_primary ? 1 : 0,
				relation: a.relation ?? null,
			});
		}
		for (const source of ['txg', 'zfs', 'journal']) expect(row(source).score).toBeNull();

		expect(row('txg').detail).toBe(sent('txg').detail ?? null);
		expect(row('txg').identity_id).toBeNull();
		expect(row('journal').raw_process_name ?? null).toBe(sent('journal').raw_process_name ?? null);
	});

	test('the writer is primary, its flush and the same-second journal line are marked, in that order', async () => {
		const { rows } = await stored();
		expect(rows.map(r => [r.source, r.is_primary, r.relation])).toEqual([
			['file', 1, null],
			['journal', 0, 'tie'],
			['txg', 0, 'flush'],
			['zfs', 0, null],
		]);
	});

	test('the events list names the primary and the cause it ties with', async () => {
		const { db, wakeEventId, rows } = await stored();
		const event = getWakeEvent(db, wakeEventId) as Row;
		const journal = rows.find(r => r.source === 'journal')!;
		expect(event).toMatchObject({ waker_process: 'middlewared', attribution_source: 'file' });
		expect(event.identity_id).not.toBeNull();
		expect(event.waker_ties).toEqual([{ process_name: journal.process_name, source: 'journal', identity_id: null }]);
	});

	test('the stream payload carries the same primary and ties as the events list', async () => {
		const { attrs, db, wakeEventId } = await stored();
		const event = getWakeEvent(db, wakeEventId) as Row;
		const payload = wakeStreamPayload(1, 'tank', WAKE_UNIX, [], attrs);
		expect(event).toMatchObject({
			waker_process: payload.waker_process,
			attribution_source: payload.attribution_source,
			attribution_confidence: payload.attribution_confidence,
			waker_ties: payload.waker_ties,
		});
	});
});
