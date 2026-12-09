import { describe, test, expect } from 'bun:test';
import { buildAttributions } from './index';
import { attributionConfidence } from './stages/score';
import type { ProbeEvent } from '../probe-client';

// Golden test for the staged pipeline (#52). This locks in the exact output of
// the pre-refactor buildAttributions so the foundation is provably behaviour-
// preserving. If a later issue intentionally changes scoring/grouping, update
// the golden values in the same commit.

const WAKE = new Date('2026-06-09T12:00:00Z');
const WAKE_UNIX = Math.floor(WAKE.getTime() / 1000);

function ev(p: Partial<ProbeEvent>): ProbeEvent {
	return {
		process: 'smbd',
		pid: 100,
		path: '/mnt/tank/shared/a.dat',
		op: 'write',
		at: new Date(WAKE_UNIX * 1000).toISOString(),
		...p,
	};
}

describe('buildAttributions (golden)', () => {
	test('empty input → empty output', () => {
		expect(buildAttributions([], WAKE, 30, 'tank')).toEqual([]);
	});

	test('groups by identity, counts read/write seconds, stamps pool + confidence', () => {
		const events: ProbeEvent[] = [
			ev({
				process: 'smbd',
				pid: 100,
				op: 'write',
				at: new Date((WAKE_UNIX - 1) * 1000).toISOString(),
			}),
			ev({
				process: 'smbd',
				pid: 100,
				op: 'read',
				at: new Date((WAKE_UNIX - 5) * 1000).toISOString(),
			}),
			ev({
				process: 'jellyfin',
				pid: 200,
				container_id: 'abc123',
				container_name: 'jellyfin',
				op: 'read',
				at: new Date((WAKE_UNIX - 20) * 1000).toISOString(),
			}),
		];

		const attrs = buildAttributions(events, WAKE, 30, 'tank');
		// score is a float and identity is a nested snapshot; assert the stable
		// fields exactly and those two separately.
		const stable = attrs.map(({ score, identity, ...rest }) => rest);

		expect(attrs[0]!.identity).toMatchObject({ rawProcess: 'smbd', process: 'smbd', knownCause: 'samba-smbd' });
		expect(attrs[1]!.identity).toMatchObject({ rawProcess: 'jellyfin', containerName: 'jellyfin', knownCause: null });

		expect(stable).toEqual([
			{
				process_name: 'smbd',
				pid: 100,
				container_id: null,
				container_name: null,
				pool: 'tank',
				source: 'file',
				read_seconds: 1,
				write_seconds: 1,
				first_event_at: WAKE_UNIX - 5,
				last_event_at: WAKE_UNIX - 1,
				confidence: 'high', // last event 1s before wake
				raw_process_name: 'smbd',
				// The KB settles smbd's identity (it declares a displayName to
				// collapse per-client children), so enrichment is attributed to
				// recognition rather than left unset.
				enrichment_source: 'knowledge',
				dataset: null,
				is_primary: true, // last event 1s before the wake — the proximate cause
			},
			{
				process_name: 'jellyfin',
				pid: 200,
				container_id: 'abc123',
				container_name: 'jellyfin',
				pool: 'tank',
				source: 'file',
				read_seconds: 1,
				write_seconds: 0,
				first_event_at: WAKE_UNIX - 20,
				last_event_at: WAKE_UNIX - 20,
				confidence: 'medium', // last event 20s before wake, within 30s window
				raw_process_name: 'jellyfin',
				enrichment_source: null,
				dataset: null,
				is_primary: false, // touched the drive 20s out; it stayed asleep through that
			},
		]);
		expect(attrs[0]!.score!).toBeGreaterThan(attrs[1]!.score!); // smbd nearer the wake + wrote
	});

	test('post-wake event caps at low confidence', () => {
		const attrs = buildAttributions([ev({ at: new Date((WAKE_UNIX + 3) * 1000).toISOString() })], WAKE, 30, 'tank');
		expect(attrs[0]?.confidence).toBe('low');
	});

	test('events with no op tag count as writes (back-compat)', () => {
		const attrs = buildAttributions(
			[{ process: 'rsync', pid: 9, path: '/mnt/tank/x', at: WAKE.toISOString() }],
			WAKE,
			30,
			null,
		);
		expect(attrs[0]?.read_seconds).toBe(0);
		expect(attrs[0]?.write_seconds).toBe(1);
		expect(attrs[0]?.pool).toBeNull();
	});

	test('counts distinct seconds per op, however many PIDs and events fill them (#646)', () => {
		const events: ProbeEvent[] = [];
		for (const back of [1, 2, 3, 3, 3]) {
			for (const pid of [100, 101]) {
				events.push(ev({ pid, op: 'read', at: new Date((WAKE_UNIX - back) * 1000).toISOString() }));
			}
		}
		events.push(ev({ op: 'write', at: new Date((WAKE_UNIX - 3) * 1000).toISOString() }));
		const [a] = buildAttributions(events, WAKE, 30, 'tank');
		expect([a?.read_seconds, a?.write_seconds]).toEqual([3, 1]);
	});
});

describe('attributionConfidence', () => {
	const cases: [number, WakeAttribution_conf][] = [
		[WAKE_UNIX - 1, 'high'],
		[WAKE_UNIX - 2, 'high'],
		[WAKE_UNIX - 3, 'medium'],
		[WAKE_UNIX - 30, 'medium'],
		[WAKE_UNIX - 31, 'unknown'],
		[WAKE_UNIX + 1, 'low'],
	];
	type WakeAttribution_conf = 'high' | 'medium' | 'low' | 'unknown';
	for (const [lastEvent, want] of cases) {
		test(`last event ${lastEvent - WAKE_UNIX}s vs wake → ${want}`, () => {
			expect(attributionConfidence(lastEvent, WAKE_UNIX, 30)).toBe(want);
		});
	}
});
