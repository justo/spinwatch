import { expect, test } from 'vitest';
import type { ActivityItemDTO, WakeEvent } from '../../api';
import { processRows } from './IoAttribution';

const FROM = 1_000_000;
const DAY = 86_400;

const session = (name: string, from: number, to: number) =>
	({ type: 'session', process_name: name, started_at: from, ended_at: to, identity_id: 3 }) as ActivityItemDTO;
const wake = (name: string | null, at: number) =>
	({ id: at, woken_at: at, waker_process: name, identity_id: null }) as WakeEvent;

test('rows rank by wakes caused, then IO time, with IO split into days', () => {
	const rows = processRows(
		[session('rsync', FROM + 100, FROM + 700), session('smbd', FROM + DAY + 10, FROM + DAY + 4000)],
		[wake('rsync', FROM + 100), wake(null, FROM + 2 * DAY)],
		FROM,
	);
	expect(rows.map(r => [r.name, r.wakes, r.sessions])).toEqual([
		['rsync', 1, 1],
		['unattributed', 1, 0],
		['smbd', 0, 1],
	]);
	expect(rows[0]!.days.slice(0, 2)).toEqual([600, 0]);
	expect(rows[2]!.days.slice(0, 2)).toEqual([0, 3990]);
	expect(rows[0]!.identityId).toBe(3);
});
