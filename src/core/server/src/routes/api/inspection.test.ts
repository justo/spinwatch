import { describe, expect, test } from 'bun:test';
import type { SleepInspection } from '@spinwatch/shared';
import { insertState, openMemoryDb, registerDisk } from '../../db';
import { insertPlatterIo } from '../../db/queries/platterIo';
import { EventStream } from '../../stream';
import { apiRoutes } from './index';

describe('GET /inspection', () => {
	test('serves the timer-reset row with its evidence for a drive that never got its quiet gap (#409)', async () => {
		const db = openMemoryDb();
		const now = Math.floor(Date.now() / 60_000) * 60;
		db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(now - 2 * 86_400, now + 60);
		db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(now - 2 * 86_400, now + 60);
		db.prepare("INSERT INTO config (key, value) VALUES ('probe_last_contact', ?)").run(String(now));
		const id = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123', hdd_standby: '30' });
		db.prepare('UPDATE disks SET hdd_standby_changed_at = NULL WHERE id = ?').run(id);
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', now - 2 * 86_400);
		const rows = Array.from({ length: 90 }, (_, i) => {
			const t = now - (90 - i) * 60;
			return {
				bucket_start: t,
				disk_id: id,
				reset: false,
				reads: i === 0 ? 5 : 0,
				writes: 0,
				sectors_read: i === 0 ? 40 : 0,
				sectors_written: 0,
				io_ticks: 0,
				sampled_from: t,
				sampled_to: t + 60,
			};
		});
		insertPlatterIo(db, rows);

		const res = await apiRoutes(db, new EventStream()).request('http://x/inspection');
		expect(res.status).toBe(200);
		const body = (await res.json()) as SleepInspection;
		const row = body.pools[0]!.disks[0]!.checks.find(c => c.id === 'timer_reset')!;
		expect(row).toMatchObject({ verdict: 'flag', status: 'shipped', issues: [409] });
		expect(row.facts.find(f => f.label === 'Longest quiet, spinning')?.value).toStartWith('1h 29m, from ');
	});
});
