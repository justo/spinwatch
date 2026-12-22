import type { Database } from 'bun:sqlite';
import { continuesRead, isTransport, READ_EVIDENCE, UNNAMED_READ } from '../poller/attribution/transport';

// Older wake rows can name the completion thread when a standby drive missed a poll.
// Physical sessions retain seconds of actual misses. Logical activity can be entirely cached.
function restoreReader(db: Database, wake: number, pool: string, at: number, worker: number): boolean {
	const failed = db
		.query<{ at: number }, [string, number, number]>(`
		SELECT DISTINCT u.recorded_at AS at FROM pool_memberships p
		JOIN disk_states a ON a.disk_id=p.disk_id AND a.recorded_at=?2
		JOIN disk_states u ON u.id=(SELECT id FROM disk_states WHERE disk_id=p.disk_id
			AND (recorded_at,id)<(a.recorded_at,a.id) ORDER BY recorded_at DESC,id DESC LIMIT 1)
		WHERE p.pool=?1 AND p.joined_at<=u.recorded_at AND (p.left_at IS NULL OR p.left_at>?2)
		  AND a.checked_at IS NOT NULL AND a.tier IN ('spinning','low_power')
		  AND u.raw_state='UNREADABLE' AND u.recorded_at<?3
		  AND ?3-u.recorded_at<=10
		  AND NOT EXISTS(SELECT 1 FROM wake_events WHERE pool=?1 AND woken_at BETWEEN u.recorded_at-10 AND ?2-1)
		  AND (SELECT CASE WHEN checked_at IS NOT NULL THEN tier END FROM disk_states WHERE disk_id=p.disk_id AND (recorded_at,id)<(u.recorded_at,u.id)
		       ORDER BY recorded_at DESC,id DESC LIMIT 1)='sleep'
		LIMIT 2`)
		.all(pool, at, worker);
	if (failed.length !== 1) return false;
	const check = failed[0]!.at;
	const candidates = db
		.query<
			{ id: number; comm: string; kernel: number; started_at: number; ended_at: number },
			[string, number, number]
		>(`
		SELECT s.id, i.raw_process AS comm, i.parent_process='kthreadd' AS kernel, s.started_at, s.ended_at
		  FROM io_sessions s LEFT JOIN attribution_identities i ON i.id=s.identity_id
		 WHERE s.pool=?1 AND s.capture_kind='ebpf_io' AND s.read_count>0 AND s.ended_at>=?2 AND s.started_at<=?3
		   AND EXISTS (SELECT 1 FROM capture_spans WHERE pool=?1 AND stream='reads' AND started_at<=?2 AND last_at>?3)
		   AND NOT EXISTS (SELECT 1 FROM capture_loss_spans WHERE pool=?1 AND stream='reads' AND started_at<=?3 AND last_at>?2)
		 LIMIT 2`)
		.all(pool, check - 10, worker - 1);
	const reader = candidates[0];
	if (
		candidates.length !== 1 ||
		!reader?.comm ||
		reader.started_at < check - 10 ||
		reader.ended_at >= check ||
		isTransport(reader.comm, !!reader.kernel)
	)
		return false;
	db.run(
		`INSERT INTO wake_attributions(wake_event_id,process_name,container_id,container_name,pool,source,read_count,write_count,
			first_event_at,last_event_at,confidence,raw_process_name,identity_id,is_primary,detail)
		SELECT ?,s.process_name,s.container_id,s.container_name,s.pool,'disk_read',1,0,s.started_at,s.started_at,'medium',
			i.raw_process,i.id,1,'Read miss before a failed power check, followed by a ZFS read completion.'
		FROM io_sessions s JOIN attribution_identities i ON i.id=s.identity_id WHERE s.id=?`,
		[wake, reader.id],
	);
	return true;
}

export function repairWorkerWakes(db: Database) {
	const rows = db
		.query<
			{
				id: number;
				wake: number;
				pool: string;
				at: number;
				worker: number;
				comm: string;
				kernel: number;
				is_primary: number;
			},
			[]
		>(`
		SELECT a.id,w.id AS wake,w.pool,w.woken_at AS at,a.first_event_at AS worker,
		       COALESCE(i.raw_process,a.raw_process_name,a.process_name) AS comm, i.parent_process='kthreadd' AS kernel,a.is_primary
		  FROM wake_attributions a JOIN wake_events w ON w.id=a.wake_event_id
		  LEFT JOIN attribution_identities i ON i.id=a.identity_id
		 WHERE a.source='disk_read' AND (i.parent_process='kthreadd' OR a.process_name GLOB 'z_rd_int*' OR a.process_name='ZFS read miss')
	`)
		.all()
		.filter(r => isTransport(r.comm, !!r.kernel) || r.comm === 'ZFS read miss');
	for (const row of rows) {
		db.run(
			`UPDATE wake_attributions SET source='zfs',process_name=?,identity_id=NULL,relation=NULL,
			raw_process_name=NULL,pid=NULL,container_id=NULL,container_name=NULL,detail=? WHERE id=?`,
			[
				row.is_primary ? UNNAMED_READ : READ_EVIDENCE,
				row.comm === 'ZFS read miss' ? 'The issuing process is unknown.' : `ZFS handled the read in ${row.comm}.`,
				row.id,
			],
		);
	}
	for (const row of rows) {
		if (!row.is_primary) continue;
		const tie = db
			.query<{ id: number }, [number]>(`SELECT id FROM wake_attributions WHERE wake_event_id=? AND relation='tie'
			AND source IN ('disk_read','txg_candidate','txg_writer') ORDER BY id LIMIT 1`)
			.get(row.wake);
		if (tie) db.run('UPDATE wake_attributions SET is_primary=1,relation=NULL WHERE id=?', [tie.id]);
		else if (!continuesRead(row.comm) || !restoreReader(db, row.wake, row.pool, row.at, row.worker)) continue;
		db.run('UPDATE wake_attributions SET is_primary=0,process_name=? WHERE id=?', [READ_EVIDENCE, row.id]);
	}
}
