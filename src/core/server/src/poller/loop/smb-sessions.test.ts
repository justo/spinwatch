import { describe, test, expect } from 'bun:test';
import { smbAddressIp } from '@spinwatch/shared';
import { openMemoryDb, insertWake, registerDisk } from '../../db';
import { getWakeSmbClients, insertWakeSmbSample } from '../../db/queries/smbSessions';
import { EventStream } from '../../stream';
import type { ProbeClient, SmbSession } from '../probe-client';
import { startPoller } from '.';
import { attachSmbSample, sampleSmbSessions } from './smb-sessions';

const silent = { debug() {}, info() {}, warn() {}, error() {} };

// What the probe serves for testdata/smbstatus/j-two-sessions-25.10.json.
const captured: SmbSession[] = [
	{ session_id: '213266286', username: 'smbtest239', machine: '::1', addresses: ['ipv6:::1:55464'] },
	{ session_id: '3248037226', username: 'smbtest239', machine: '127.0.0.1', addresses: ['ipv4:127.0.0.1:52578'] },
];

function wakeRow(db: ReturnType<typeof openMemoryDb>): number {
	registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
	return insertWake(db, { pool: 'tank', device: '/dev/sda' }).wakeEventId;
}

describe('smbAddressIp', () => {
	test('drops the family prefix and the port', () => {
		expect(smbAddressIp('ipv4:192.0.2.11:49702')).toBe('192.0.2.11');
		expect(smbAddressIp('ipv6:::1:55464')).toBe('::1');
	});
	test('leaves anything else alone', () => {
		expect(smbAddressIp('::1')).toBe('::1');
		expect(smbAddressIp('listening-post')).toBe('listening-post');
	});
});

describe('wake SMB clients', () => {
	test('a wake with no sample is not known, never "nobody connected"', () => {
		const db = openMemoryDb();
		expect(getWakeSmbClients(db, wakeRow(db))).toEqual({ sampled: false, sampled_at: null, error: null, sessions: [] });
	});

	test('a sample with no sessions is nobody connected', () => {
		const db = openMemoryDb();
		const id = wakeRow(db);
		insertWakeSmbSample(db, id, { sampledAt: 100, sessions: [] });
		expect(getWakeSmbClients(db, id)).toEqual({ sampled: true, sampled_at: 100, error: null, sessions: [] });
	});

	test('stores each session with its addresses and derived IPs', () => {
		const db = openMemoryDb();
		const id = wakeRow(db);
		insertWakeSmbSample(db, id, { sampledAt: 100, sessions: captured });
		const got = getWakeSmbClients(db, id);
		expect(got.sampled).toBe(true);
		expect(got.sessions.map(s => [s.session_id, s.machine, s.ips])).toEqual([
			['213266286', '::1', ['::1']],
			['3248037226', '127.0.0.1', ['127.0.0.1']],
		]);
		expect(got.sessions[1]!.addresses).toEqual(['ipv4:127.0.0.1:52578']);
	});

	test('a failed sample keeps its reason and reads as not sampled', () => {
		const db = openMemoryDb();
		const id = wakeRow(db);
		insertWakeSmbSample(db, id, { sampledAt: 100, error: 'probe /smb/sessions: status 503' });
		expect(getWakeSmbClients(db, id)).toEqual({
			sampled: false,
			sampled_at: 100,
			error: 'probe /smb/sessions: status 503',
			sessions: [],
		});
	});

	test('sessions cascade away with their wake', () => {
		const db = openMemoryDb();
		const id = wakeRow(db);
		insertWakeSmbSample(db, id, { sampledAt: 100, sessions: captured });
		db.prepare('DELETE FROM wake_events WHERE id = ?').run(id);
		expect((db.prepare('SELECT COUNT(*) AS n FROM wake_smb_sessions').get() as { n: number }).n).toBe(0);
	});
});

describe('sampleSmbSessions', () => {
	const signal = new AbortController().signal;

	test('a probe without the method is a failed sample, not a throw', async () => {
		const sample = await sampleSmbSessions({ probe: {} as ProbeClient, signal, log: silent });
		expect('error' in sample).toBe(true);
	});

	test('storing after the wake was pruned is logged, not thrown', async () => {
		const db = openMemoryDb();
		const warnings: string[] = [];
		await attachSmbSample(db, 999, Promise.resolve({ sampledAt: 1, sessions: captured }), {
			...silent,
			warn: msg => warnings.push(msg),
		});
		expect(warnings).toEqual(['storing SMB clients failed']);
	});

	test('a sample that resolves after a restore is not stored against the restored wake', async () => {
		const db = openMemoryDb();
		const id = wakeRow(db);
		await attachSmbSample(db, id, Promise.resolve({ sampledAt: 1, sessions: captured }), silent, () => false);
		expect(getWakeSmbClients(db, id).sampled).toBe(false);
	});
});

describe('poller SMB enrichment (#239)', () => {
	function smbProbe(state: { current: string }, smbSessions: () => Promise<SmbSession[]>): ProbeClient {
		return {
			describe: () => 'fake',
			drives: async () => [{ device: '/dev/sda', pool: 'tank', model: 'WD', state: state.current, serial: 'S-A' }],
			health: async () => {},
			info: async () => ({ watch_paths: [], monitored_devices: [] }),
			eventsQuery: async () => [],
			smbSessions,
			sleep: async () => {},
		} as unknown as ProbeClient;
	}

	const count = (db: ReturnType<typeof openMemoryDb>, table: string) =>
		(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

	test('a slow sample never holds the wake back, and lands on it when it answers', async () => {
		const db = openMemoryDb();
		const state = { current: 'STANDBY_Z' };
		let answer: (s: SmbSession[]) => void = () => {};
		const pending = new Promise<SmbSession[]>(resolve => {
			answer = resolve;
		});
		const handle = startPoller({
			db,
			stream: new EventStream(),
			probe: smbProbe(state, () => pending),
			log: silent,
			intervalOverrideSeconds: 1,
		});
		await handle.started;
		state.current = 'ACTIVE';
		await new Promise(r => setTimeout(r, 1_300));

		expect(count(db, 'wake_events')).toBe(1);
		expect(count(db, 'wake_smb_samples')).toBe(0);

		answer(captured);
		await new Promise(r => setTimeout(r, 10));
		await handle.stop();

		const id = (db.prepare('SELECT id FROM wake_events').get() as { id: number }).id;
		expect(getWakeSmbClients(db, id).sessions.map(s => s.session_id)).toEqual(['213266286', '3248037226']);
	});

	test('a failing probe costs the clients, not the wake', async () => {
		const db = openMemoryDb();
		const state = { current: 'STANDBY_Z' };
		const handle = startPoller({
			db,
			stream: new EventStream(),
			probe: smbProbe(state, async () => {
				throw new Error('probe /smb/sessions: status 503');
			}),
			log: silent,
			intervalOverrideSeconds: 1,
		});
		await handle.started;
		state.current = 'ACTIVE';
		await new Promise(r => setTimeout(r, 1_300));
		await handle.stop();

		expect(count(db, 'wake_events')).toBe(1);
		const id = (db.prepare('SELECT id FROM wake_events').get() as { id: number }).id;
		expect(getWakeSmbClients(db, id)).toMatchObject({ sampled: false, error: 'probe /smb/sessions: status 503' });
	});
});
