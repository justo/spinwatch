import { describe, expect, test } from 'bun:test';
import type { ChangeComparison, ChangeMarker } from '@spinwatch/shared';
import { openMemoryDb, registerDisk } from '../../db';
import { recordAppVersion, recordMarker } from '../../db/queries/changeMarkers';
import { EventStream } from '../../stream';
import { apiRoutes } from './index';

const DAY = 86_400;

function app() {
	const db = openMemoryDb();
	const diskId = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL1', label: 'tank-1' });
	return { db, diskId, api: apiRoutes(db, new EventStream()) };
}

const now = () => Math.floor(Date.now() / 1000);
const post = (a: ReturnType<typeof app>, body: unknown) =>
	a.api.request('http://x/change-markers', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});

describe('change markers API', () => {
	test('records version transitions once, including rollbacks and repeated upgrades', async () => {
		const a = app();
		const t = now() - 10;
		recordAppVersion(a.db, '1.0.0', t);
		recordAppVersion(a.db, undefined, t + 1);
		recordAppVersion(a.db, '0.0.0-dev', t + 2);
		expect(await (await a.api.request('http://x/change-markers')).json()).toEqual([]);

		recordAppVersion(a.db, '1.1.0', t + 3);
		recordAppVersion(a.db, '1.1.0', t + 4);
		recordAppVersion(a.db, '1.0.0', t + 5);
		recordAppVersion(a.db, '1.1.0', t + 6);

		const markers = (await (await a.api.request('http://x/change-markers')).json()) as ChangeMarker[];
		expect(markers.map(m => [m.at, m.label])).toEqual([
			[t + 3, 'SpinWatch 1.0.0 → 1.1.0'],
			[t + 5, 'SpinWatch 1.1.0 → 1.0.0'],
			[t + 6, 'SpinWatch 1.0.0 → 1.1.0'],
		]);
		expect(markers[0]).toMatchObject({
			kind: 'app_version_changed',
			source: 'detected',
			scope: { type: 'system' },
		});
	});

	test('an operator marks a change on a pool, a drive or the whole system', async () => {
		const a = app();
		const at = now() - DAY;
		const pool = await post(a, { at, label: ' Moved the app dataset ', scope: { type: 'pool', pool: 'tank' } });
		expect(pool.status).toBe(201);
		expect(await pool.json()).toMatchObject({
			at,
			kind: 'operator',
			source: 'operator',
			label: 'Moved the app dataset',
			scope: { type: 'pool', pool: 'tank' },
		});
		const drive = (await (
			await post(a, { at, label: 'Reseated', scope: { type: 'drive', disk_id: a.diskId } })
		).json()) as ChangeMarker;
		expect(drive.scope).toEqual({ type: 'drive', disk_id: a.diskId, pool: 'tank' });
		expect((await post(a, { at, label: 'Updated TrueNAS', scope: { type: 'system' } })).status).toBe(201);

		const list = (await (await a.api.request(`http://x/change-markers?from=${at - 1}`)).json()) as ChangeMarker[];
		expect(list.map(m => m.label)).toEqual(['Moved the app dataset', 'Reseated', 'Updated TrueNAS']);
	});

	test('rejects a bad marker', async () => {
		const a = app();
		const ok = { at: now() - 60, label: 'x', scope: { type: 'system' } };
		for (const body of [
			null,
			{ ...ok, at: 'yesterday' },
			{ ...ok, at: now() + DAY },
			{ ...ok, label: '  ' },
			{ ...ok, label: 'x'.repeat(201) },
			{ ...ok, scope: { type: 'dataset' } },
			{ ...ok, scope: { type: 'pool', pool: 'nosuchpool' } },
			{ ...ok, scope: { type: 'drive', disk_id: 999 } },
		]) {
			expect((await post(a, body)).status).toBe(400);
		}
	});

	test('only an operator marker can be deleted', async () => {
		const a = app();
		const detected = recordMarker(a.db, {
			at: now() - DAY,
			kind: 'hdd_standby_changed',
			source: 'detected',
			scope: { type: 'drive', disk_id: a.diskId, pool: 'tank' },
			label: 'HDD Standby 10 min → 30 min',
		})!;
		const mine = (await (
			await post(a, { at: now() - DAY, label: 'x', scope: { type: 'system' } })
		).json()) as ChangeMarker;
		const del = (id: number | string) => a.api.request(`http://x/change-markers/${id}`, { method: 'DELETE' });
		expect((await del(detected)).status).toBe(409);
		expect((await del(mine.id)).status).toBe(204);
		expect((await del(mine.id)).status).toBe(404);
		expect((await del('x')).status).toBe(400);
	});

	test('serves the comparison, honouring days', async () => {
		const a = app();
		const t = now();
		a.db.prepare('UPDATE pool_memberships SET joined_at = ?').run(t - 30 * DAY);
		a.db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(t - 30 * DAY, t);
		a.db
			.prepare("INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at) VALUES (?, 'IDLE', 'spinning', ?)")
			.run(a.diskId, t - 30 * DAY);
		a.db
			.prepare("INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at) VALUES (?, 'STANDBY', 'sleep', ?)")
			.run(a.diskId, t - 10 * DAY);
		const id = recordMarker(a.db, {
			at: t - 10 * DAY,
			kind: 'operator',
			source: 'operator',
			scope: { type: 'pool', pool: 'tank' },
			label: 'x',
		})!;
		recordAppVersion(a.db, '1.0.0', t - 30 * DAY);
		recordAppVersion(a.db, '1.1.0', t - 9 * DAY);

		const res = await a.api.request(`http://x/change-markers/${id}/comparison?days=3`);
		const body = (await res.json()) as ChangeComparison;
		expect(body.window_seconds).toBe(3 * DAY);
		expect(body.subjects[0]).toMatchObject({ kind: 'pool', name: 'tank' });
		expect(body.subjects[0]!.before.asleep_share).toBe(0);
		expect(body.subjects[0]!.after.asleep_share).toBe(1);
		expect((await a.api.request('http://x/change-markers/999/comparison')).status).toBe(404);
	});
});
