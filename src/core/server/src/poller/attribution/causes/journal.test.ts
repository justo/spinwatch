import { describe, test, expect } from 'bun:test';
import { buildJournalAttributions } from './journal';
import type { JournalEntry } from '../../probe-client';

const WAKE = new Date('2026-06-09T12:00:00Z');
const WAKE_UNIX = Math.floor(WAKE.getTime() / 1000);

function entry(comm: string, offsetSec: number, opts: Partial<JournalEntry> = {}): JournalEntry {
	return {
		at: new Date((WAKE_UNIX + offsetSec) * 1000).toISOString(),
		unit: opts.unit ?? `${comm}.service`,
		comm,
		pid: opts.pid ?? 0,
		message: opts.message ?? '',
	};
}

describe('buildJournalAttributions', () => {
	test('empty input → empty output', () => {
		expect(buildJournalAttributions([], WAKE, 'tank')).toEqual([]);
	});

	test('collapses entries by daemon, tagged source=journal at medium confidence', () => {
		const attrs = buildJournalAttributions([entry('zed', -20, { pid: 811 }), entry('zed', -3)], WAKE, 'tank');

		expect(attrs).toEqual([
			{
				process_name: 'zed',
				pid: 811,
				container_id: null,
				container_name: null,
				pool: 'tank',
				source: 'journal',
				read_seconds: 0,
				write_seconds: 0,
				first_event_at: WAKE_UNIX - 20,
				last_event_at: WAKE_UNIX - 3,
				confidence: 'medium', // circumstantial, never 'high'
				detail: 'zed.service', // representative line nearest the wake
			},
		]);
	});

	test('one attribution per daemon', () => {
		const attrs = buildJournalAttributions(
			[entry('zed', -10), entry('middlewared', -5), entry('zed', -2)],
			WAKE,
			'tank',
		);
		expect(attrs.map(a => a.process_name).sort()).toEqual(['middlewared', 'zed']);
		expect(attrs.every(a => a.source === 'journal')).toBe(true);
	});

	test('daemon seen only after the wake is low confidence', () => {
		const attrs = buildJournalAttributions([entry('zed', 4), entry('zed', 12)], WAKE, 'tank');
		expect(attrs[0]?.confidence).toBe('low');
	});

	test('detail carries the representative log line nearest the wake', () => {
		const attrs = buildJournalAttributions(
			[entry('zed', -30, { message: 'far' }), entry('zed', -2, { message: 'eid=42 class=scrub_start pool=tank' })],
			WAKE,
			'tank',
		);
		expect(attrs[0]?.detail).toBe('zed.service · eid=42 class=scrub_start pool=tank');
	});

	test('falls back to unit (without .service) when comm is empty', () => {
		const e: JournalEntry = {
			at: new Date((WAKE_UNIX - 5) * 1000).toISOString(),
			unit: 'zfs-zed.service',
			comm: '',
			pid: 0,
			message: 'scrub',
		};
		const attrs = buildJournalAttributions([e], WAKE, 'tank');
		expect(attrs[0]?.process_name).toBe('zfs-zed');
	});

	describe('names a daemon the KB recognises (#180)', () => {
		test('groups a truncated middleware worker with the main daemon and preserves its raw name', () => {
			const attrs = buildJournalAttributions(
				[
					entry('middlewared (wo', -6, { unit: 'middlewared.service', message: 'Snapshot taken' }),
					entry('asyncio_loop', -4, { unit: 'middlewared.service' }),
				],
				WAKE,
				'tank',
			);
			expect(attrs).toHaveLength(1);
			expect(attrs[0]).toMatchObject({
				process_name: 'middlewared',
				raw_process_name: 'middlewared (wo',
				enrichment_source: 'knowledge',
				first_event_at: WAKE_UNIX - 6,
				last_event_at: WAKE_UNIX - 4,
				confidence: 'medium',
			});
		});

		test('keeps replication workers distinct from middlewared across release names', () => {
			const attrs = buildJournalAttributions(
				[
					entry('middlewared (wo', -6, { unit: 'middlewared.service' }),
					entry('middlewared (ze', -5, { unit: '' }),
					entry('mw-zettarepl', -4, { unit: '' }),
				],
				WAKE,
				'tank',
			);
			expect(attrs.map(a => [a.process_name, a.raw_process_name])).toEqual([
				['middlewared', 'middlewared (wo'],
				['zettarepl', 'middlewared (ze'],
			]);
		});

		test('one shape per name: 25.x asyncio_loop and 27 middlewared collapse into one cause', () => {
			const attrs = buildJournalAttributions(
				[
					entry('asyncio_loop', -6, { unit: 'middlewared.service' }),
					entry('middlewared', -4, { unit: 'middlewared.service' }),
				],
				WAKE,
				'tank',
			);
			expect(attrs.map(a => [a.process_name, a.raw_process_name])).toEqual([['middlewared', 'asyncio_loop']]);
		});

		test('a comm that already is the display name keeps no raw name', () => {
			const [a] = buildJournalAttributions([entry('middlewared', -4)], WAKE, 'tank');
			expect(a!.process_name).toBe('middlewared');
			expect(a!.raw_process_name).toBeUndefined();
			expect(a!.enrichment_source).toBeUndefined();
		});

		test('collapses per-client smbd children onto smbd', () => {
			const [a] = buildJournalAttributions([entry('smbd[192.168.1.', -4, { unit: 'smbd.service' })], WAKE, 'tank');
			expect(a!.process_name).toBe('smbd');
			expect(a!.raw_process_name).toBe('smbd[192.168.1.');
		});

		test('asyncio_loop outside middlewared.service is not middlewared', () => {
			for (const unit of ['', 'other.service', 'session-3.scope']) {
				const [a] = buildJournalAttributions([entry('asyncio_loop', -4, { unit })], WAKE, 'tank');
				expect(a!.process_name).toBe('asyncio_loop');
			}
		});

		test('recognition does not raise confidence', () => {
			const [before] = buildJournalAttributions(
				[entry('asyncio_loop', -4, { unit: 'middlewared.service' })],
				WAKE,
				'tank',
			);
			const [after] = buildJournalAttributions(
				[entry('asyncio_loop', 4, { unit: 'middlewared.service' })],
				WAKE,
				'tank',
			);
			expect([before!.confidence, after!.confidence]).toEqual(['medium', 'low']);
		});
	});
});
