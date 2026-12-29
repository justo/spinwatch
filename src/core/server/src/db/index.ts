import { READ_EVIDENCE, UNNAMED_READ } from '../poller/attribution/transport';
import { Database } from 'bun:sqlite';
import type { Tier } from '@spinwatch/hdddb';
import type { AlertSeverity, AlertSurface } from '@spinwatch/shared';
import { runMigrations } from './migrations';
import { prepareMigration, type MigrationBackup } from './premigrate';
import { prepareDatabaseFile, restrictBackupDirectory } from './files';
import { forgetIdentityIds, upsertIdentity, type IdentityFields } from './identities';
import { BUSY_WINDOW_SECONDS, recordActivitySeconds } from './queries/activitySeconds';
import { recordStandbyChange } from './queries/changeMarkers';
import { addGrowth, addSession, pruneRollup, storedSession } from '../ioRollup/rollup';

const pick = (s: IoSession) => ({
	ended_at: s.ended_at,
	read_count: s.read_count,
	write_count: s.write_count,
	active_seconds: s.active_seconds,
});

// One process observed touching the pool around a wake event.
export type WakeAttributionStatus = 'confirmed' | 'unavailable' | 'unresolved';

export type WakeAttribution = {
	process_name: string;
	pid?: number | null;
	container_id?: string | null;
	container_name?: string | null;
	pool?: string | null;
	source: 'zfs' | 'txg' | 'journal' | 'disk_read' | 'txg_writer' | 'txg_candidate'; // which sensor produced it
	read_count: number;
	write_count: number;
	first_event_at: number;
	last_event_at: number;
	confidence: 'high' | 'medium' | 'low' | 'unknown';
	// Provenance (#56) — why this attribution exists. All optional/nullable.
	raw_process_name?: string | null; // comm as captured, before enrichment
	enrichment_source?: string | null; // which enricher produced the identity
	dataset?: string | null; // resolved ZFS dataset
	detail?: string | null; // source-specific summary (txg bytes, journal line)
	score?: number | null; // raw composite score behind the label
	is_primary?: boolean; // chosen as the wake's primary cause
	// To the primary: `tie` — the evidence cannot separate it; `flush` — the txg
	// that committed the primary's (or a tie's) writes.
	relation?: 'tie' | 'flush' | null;
	// Knowledge base (#78). The captured facts behind this attribution, so
	// insertWake can resolve it to a row in attribution_identities — which is
	// where the recognised cause lives, so a re-match updates one row instead of
	// every attribution referencing it. Causes with no process (zfs, txg, journal) have
	// no process identity and leave this unset.
	identity?: IdentityFields;
};

export function openDb(path: string): Database {
	prepareDatabaseFile(path);
	restrictBackupDirectory(path);
	const db = new Database(path, { create: true });
	db.exec('PRAGMA journal_mode = WAL');
	db.exec('PRAGMA foreign_keys = ON');
	let backup: MigrationBackup | null = null;
	try {
		backup = prepareMigration(db);
		runMigrations(db);
	} catch (e) {
		backup?.discard();
		db.close();
		throw e;
	}
	backup?.commit();
	return db;
}

export function openMemoryDb(): Database {
	const db = new Database(':memory:');
	db.exec('PRAGMA foreign_keys = ON');
	runMigrations(db);
	return db;
}

// registerDisk upserts a physical disk and manages its pool membership.
//
// Lookup priority:
//   1. serial number (stable hardware identity)
//   2. device path via open pool_memberships — serial-less drives only (#60)
//   3. INSERT new disk if not found by either
//
// Membership lifecycle:
//   - No open membership → INSERT new membership
//   - Different pool or device path → close old membership, INSERT new one
//   - Same pool and device → no-op
export function registerDisk(
	db: Database,
	d: {
		device: string;
		pool?: string | null;
		model?: string | null;
		serial?: string | null;
		label?: string | null;
		spec_id?: string | null;
		// Undefined leaves the stored value alone; null records that the probe sent none.
		hdd_standby?: string | null;
		adv_power_mgmt?: string | null;
		// The probe's EPC object as JSON. Undefined (not yet read) keeps the last one.
		epc?: string;
	},
	at = Math.floor(Date.now() / 1000),
): number {
	return db.transaction(() => {
		let diskId: number | null = null;

		if (d.serial) {
			const row = db.prepare('SELECT id FROM disks WHERE serial = ?').get(d.serial) as {
				id: number;
			} | null;
			if (row) diskId = row.id;
		}

		// Serial-less drives only: ungated, a new drive on a departed one's
		// /dev/sdX inherited that disk's row, identity and history (#60).
		if (diskId === null && !d.serial) {
			const row = db
				.prepare('SELECT disk_id FROM pool_memberships WHERE device = ? AND left_at IS NULL')
				.get(d.device) as { disk_id: number } | null;
			if (row) diskId = row.disk_id;
		}

		if (diskId === null) {
			const result = db
				.prepare(
					'INSERT INTO disks (model, serial, spec_id, label, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
				)
				.run(d.model ?? null, d.serial ?? null, d.spec_id ?? 'generic', d.label ?? null, at, at);
			diskId = Number(result.lastInsertRowid);
		} else {
			// Update mutable metadata only when caller provides a value (COALESCE
			// keeps existing on null). last_seen_at is stamped unconditionally —
			// registerDisk runs once per reported drive per poll tick, so this is
			// the "the probe can still see this disk" heartbeat that the
			// drive_vanished rule (#126) checks for staleness.
			db.prepare(`
        UPDATE disks SET
          model        = COALESCE(?, model),
          spec_id      = COALESCE(?, spec_id),
          label        = COALESCE(?, label),
          last_seen_at = ?
        WHERE id = ?
      `).run(d.model ?? null, d.spec_id ?? null, d.label ?? null, at, diskId);
		}
		if (d.hdd_standby !== undefined) {
			// A null from the probe is "not reported", not a new timer, so it never stamps.
			const prev = db.prepare('SELECT hdd_standby FROM disks WHERE id = ?').get(diskId) as {
				hdd_standby: string | null;
			};
			const stamped = db
				.prepare(
					`UPDATE disks SET hdd_standby_changed_at = ?
          WHERE id = ? AND ? IS NOT NULL AND hdd_standby IS NOT ? RETURNING hdd_standby_changed_at AS at`,
				)
				.get(at, diskId, d.hdd_standby, d.hdd_standby) as { at: number } | null;
			db.prepare('UPDATE disks SET hdd_standby = ? WHERE id = ?').run(d.hdd_standby, diskId);
			if (stamped && d.hdd_standby !== null) {
				recordStandbyChange(db, diskId, stamped.at, prev.hdd_standby, d.hdd_standby, d.pool || null);
			}
		}
		if (d.adv_power_mgmt !== undefined) {
			db.prepare('UPDATE disks SET adv_power_mgmt = ? WHERE id = ?').run(d.adv_power_mgmt, diskId);
		}
		if (d.epc !== undefined) {
			db.prepare('UPDATE disks SET epc = ? WHERE id = ? AND epc IS NOT ?').run(d.epc, diskId, d.epc);
		}

		const pool = d.pool ?? '';

		// Another disk still holding this path open has departed (a swap, or a
		// reboot reshuffle). Closing it upholds the per-device index (#60).
		db.prepare('UPDATE pool_memberships SET left_at = ? WHERE device = ? AND left_at IS NULL AND disk_id != ?').run(
			at,
			d.device,
			diskId,
		);

		const existing = db
			.prepare('SELECT id, device, pool FROM pool_memberships WHERE disk_id = ? AND left_at IS NULL')
			.get(diskId) as { id: number; device: string; pool: string } | null;

		if (existing?.pool === pool && existing.device === d.device) return diskId;

		// A path reassignment earlier in the tick may already have closed this disk's membership.
		const previous =
			existing ??
			(db.prepare('SELECT pool FROM pool_memberships WHERE disk_id = ? ORDER BY id DESC LIMIT 1').get(diskId) as {
				pool: string;
			} | null);
		if (existing) db.prepare('UPDATE pool_memberships SET left_at = ? WHERE id = ?').run(at, existing.id);
		db.prepare('INSERT INTO pool_memberships (disk_id, pool, device, joined_at) VALUES (?, ?, ?, ?)').run(
			diskId,
			pool,
			d.device,
			at,
		);

		if (previous && previous.pool !== pool) {
			// The vdev reading described the pool this disk just left, and
			// applyVdevState only ever touches disks a pool still reports — so
			// without this a drive pulled after a fault keeps FAULTED forever and
			// the UI tints its timeline red for a pool it is no longer in (#209).
			db.prepare(
				"UPDATE disks SET vdev_state = '', vdev_note = '', vdev_read = 0, vdev_write = 0, vdev_cksum = 0 WHERE id = ?",
			).run(diskId);
		}

		return diskId;
	})();
}

export function getDiskIdByDevice(db: Database, device: string): number | null {
	const row = db.prepare('SELECT disk_id FROM pool_memberships WHERE device = ? AND left_at IS NULL').get(device) as {
		disk_id: number;
	} | null;
	return row ? row.disk_id : null;
}

export function insertState(
	db: Database,
	device: string,
	rawState: string,
	tier: Tier,
	ts: number,
	checkedAt?: number,
): number {
	const diskId = getDiskIdByDevice(db, device);
	if (diskId === null) throw new Error(`unknown device: ${device}`);
	db.prepare('INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at, checked_at) VALUES (?, ?, ?, ?, ?)').run(
		diskId,
		rawState,
		tier,
		ts,
		checkedAt ?? null,
	);
	return diskId;
}

// A member drive of a wake event. Absent `io` stores as io_sampled=0 — no
// diskstats samples bracketed the wake, which is not a measured zero (#302).
export type WakeMember = {
	device: string;
	io?: WakeDiskIo | null;
};

export type WakeDiskIo = {
	reads: number;
	writes: number;
	sectors_read: number;
	sectors_written: number;
	io_ticks: number;
	reset: boolean;
	from: number;
	to: number;
};

function resolveMembers(db: Database, members: WakeMember[]) {
	return members.map(m => {
		const diskId = getDiskIdByDevice(db, m.device);
		if (diskId === null) throw new Error(`unknown device: ${m.device}`);
		return { ...m, diskId };
	});
}

function insertMembers(db: Database, wakeEventId: number, members: (WakeMember & { diskId: number })[]) {
	const memberStmt = db.prepare(`
    INSERT INTO wake_event_disks
      (wake_event_id, disk_id, io_sampled, io_reset, io_reads, io_writes,
       io_sectors_read, io_sectors_written, io_ticks, io_window_from, io_window_to)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
	for (const m of members) {
		const io = m.io ?? null;
		memberStmt.run(
			wakeEventId,
			m.diskId,
			io ? 1 : 0,
			io?.reset ? 1 : 0,
			io?.reads ?? null,
			io?.writes ?? null,
			io?.sectors_read ?? null,
			io?.sectors_written ?? null,
			io?.io_ticks ?? null,
			io?.from ?? null,
			io?.to ?? null,
		);
	}
}

// The pool's newest wake at or after `since`, with its member disks, for a
// drive that spins up a tick behind its peers to join rather than be attributed
// afresh.
export function recentPoolWake(
	db: Database,
	pool: string,
	since: number,
): { id: number; woken_at: number; diskIds: number[] } | null {
	const row = db
		.prepare(
			'SELECT id, woken_at FROM wake_events WHERE pool = ? AND woken_at >= ? ORDER BY woken_at DESC, id DESC LIMIT 1',
		)
		.get(pool, since) as { id: number; woken_at: number } | null;
	if (!row) return null;
	const diskIds = (
		db.prepare('SELECT disk_id FROM wake_event_disks WHERE wake_event_id = ?').all(row.id) as { disk_id: number }[]
	).map(r => r.disk_id);
	return { ...row, diskIds };
}

// Adds drives to a wake already recorded. The event keeps its time and its
// attributions: what woke the pool is what woke the follower.
export function joinWake(db: Database, wakeEventId: number, disks: WakeMember[]): number[] {
	if (disks.length === 0) throw new Error('joinWake: no member disks');
	const resolved = resolveMembers(db, disks);
	db.transaction(() => insertMembers(db, wakeEventId, resolved))();
	return resolved.map(m => m.diskId);
}

// One transaction. Drives on the same pool that woke together in the same poll
// tick share one event, each contributing a wake_event_disks row. `device` is
// sugar for `disks: [{ device }]`.
export function insertWake(
	db: Database,
	payload: {
		pool?: string | null;
		woken_at?: number;
		disks?: WakeMember[];
		attributions?: WakeAttribution[];
		attributionStatus?: WakeAttributionStatus;
		// Single-drive convenience form (equivalent to disks: [{ device }]).
		device?: string;
	},
): { diskIds: number[]; wokenAt: number; wakeEventId: number } {
	const members: WakeMember[] = payload.disks ?? (payload.device ? [{ device: payload.device }] : []);
	if (members.length === 0) throw new Error('insertWake: no member disks');
	const resolved = resolveMembers(db, members);

	return db.transaction(() => {
		const wokenAt = payload.woken_at ?? Math.floor(Date.now() / 1000);
		const result = db
			.prepare('INSERT INTO wake_events (woken_at, pool, attribution_status) VALUES (?, ?, ?)')
			.run(wokenAt, payload.pool ?? '', payload.attributionStatus ?? null);
		const wakeEventId = Number(result.lastInsertRowid);

		insertMembers(db, wakeEventId, resolved);

		insertWakeAttributions(db, wakeEventId, wokenAt, payload.attributions ?? []);
		return { diskIds: resolved.map(m => m.diskId), wokenAt, wakeEventId };
	})();
}

function insertWakeAttributions(db: Database, wakeEventId: number, wokenAt: number, attrs: WakeAttribution[]): void {
	if (attrs.length === 0) return;
	const stmt = db.prepare(`
        INSERT INTO wake_attributions
          (wake_event_id, process_name, pid, container_id, container_name, pool, source,
           read_count, write_count, first_event_at, last_event_at, confidence,
           raw_process_name, enrichment_source, dataset, detail, score, is_primary,
           relation, identity_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
	for (const a of attrs) {
		const identityId = a.identity ? upsertIdentity(db, a.identity, wokenAt) : null;
		stmt.run(
			wakeEventId,
			a.process_name,
			a.pid ?? null,
			a.container_id ?? null,
			a.container_name ?? null,
			a.pool ?? null,
			a.source,
			a.read_count,
			a.write_count,
			a.first_event_at,
			a.last_event_at,
			a.confidence,
			a.raw_process_name ?? null,
			a.enrichment_source ?? null,
			a.dataset ?? null,
			a.detail ?? null,
			a.score ?? null,
			a.is_primary ? 1 : 0,
			a.relation ?? null,
			identityId,
		);
	}
}

export function finishWakeAttribution(
	db: Database,
	wakeEventId: number,
	wokenAt: number,
	status: WakeAttributionStatus,
	attrs: WakeAttribution[],
	expectedStatus: 'unavailable' | 'confirmed' = 'unavailable',
): boolean {
	return db.transaction(() => {
		const updated = db
			.prepare('UPDATE wake_events SET attribution_status = ? WHERE id = ? AND woken_at = ? AND attribution_status = ?')
			.run(status, wakeEventId, wokenAt, expectedStatus);
		if (updated.changes === 0) return false;
		if (expectedStatus === 'confirmed') {
			db.prepare(
				"DELETE FROM wake_attributions WHERE wake_event_id = ? AND (source IN ('disk_read', 'txg', 'txg_writer', 'txg_candidate') OR (source='zfs' AND process_name IN (?,?)))",
			).run(wakeEventId, UNNAMED_READ, READ_EVIDENCE);
		}
		insertWakeAttributions(db, wakeEventId, wokenAt, attrs);
		return true;
	})();
}

// One coverage session per poll-loop lifetime lets the timeline tell "drive
// held a single state for hours" apart from "the daemon was down" (#61).

export type SessionRow = {
	id: number;
	started_at: number;
	last_seen_at: number;
	ended_at: number | null;
	effective_end: number; // ended_at ?? last_seen_at — when coverage actually ends
};

export function startSession(db: Database): number {
	const r = db
		.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (unixepoch(), unixepoch())')
		.run();
	return Number(r.lastInsertRowid);
}

// The heartbeat calls this so coverage tracks liveness even when no shutdown is
// ever observed (hard kill, OOM, power loss).
export function touchSession(db: Database, id: number): void {
	db.prepare('UPDATE daemon_sessions SET last_seen_at = unixepoch() WHERE id = ?').run(id);
}

export function endSession(db: Database, id: number): void {
	db.prepare('UPDATE daemon_sessions SET ended_at = unixepoch(), last_seen_at = unixepoch() WHERE id = ?').run(id);
}

// Deletes time-series rows older than `retentionDays` (#32): disk_states by
// recorded_at, wake_events by woken_at, with wake_attributions following via ON
// DELETE CASCADE. Physical disks, pool memberships and daemon sessions are
// never touched, and retentionDays <= 0 keeps everything.
export function pruneRetention(
	db: Database,
	retentionDays: number,
	now: number = Math.floor(Date.now() / 1000),
	sessionDays: number = retentionDays,
): { states: number; wakes: number; vdevStates: number } {
	if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
		return { states: 0, wakes: 0, vdevStates: 0 };
	}
	const cutoff = now - retentionDays * 86_400;
	return db.transaction(() => {
		const states = db.prepare('DELETE FROM disk_states WHERE recorded_at < ?').run(cutoff).changes;
		// vdev_state_history is a transition log like disk_states, and grows on
		// every counter change — so a failing drive writes to it fastest, exactly
		// when retention matters most.
		const vdevStates = db.prepare('DELETE FROM vdev_state_history WHERE recorded_at < ?').run(cutoff).changes;
		db.prepare('DELETE FROM platter_busy_hourly WHERE hour_start + 3600 <= ?').run(cutoff);
		// Process totals come from the rollup, so it stays as long as the sessions listed beside them.
		if (sessionDays > 0) pruneRollup(db, Math.min(cutoff, now - sessionDays * 86_400));
		// Count wake_events explicitly rather than via `.changes`: a wake's member
		// rows (wake_event_disks) and attributions cascade-delete, and bun's
		// `.changes` includes those cascaded rows — which would overcount wakes.
		const wakes = (
			db.prepare('SELECT COUNT(*) AS n FROM wake_events WHERE woken_at < ?').get(cutoff) as {
				n: number;
			}
		).n;
		db.prepare('DELETE FROM wake_events WHERE woken_at < ?').run(cutoff);
		return { states: Number(states), wakes: Number(wakes), vdevStates: Number(vdevStates) };
	})();
}

// An io_session (#84) is a ranged interval of IO from one identity
// (process_name + container + pool), coalesced across short idle gaps — the
// wake-independent counterpart to a point-in-time wake event. The sampler keeps
// live sessions in memory and persists them through these helpers.

// IoSession is the live, in-memory + persisted shape of one activity session.
// `id` is null until the session's first flush, then the assigned rowid so
// subsequent flushes update it in place. `open` is true while live.
export type IoSession = {
	id: number | null;
	process_name: string;
	container_id: string;
	container_name: string;
	pool: string;
	dataset: string | null;
	// Dataset observations waiting for this session's next successful flush.
	pendingDatasets?: Map<string, number>;
	started_at: number;
	ended_at: number;
	read_count: number;
	write_count: number;
	sample_count: number;
	active_seconds: number;
	// Logical seconds awaiting a successful flush, including any previous failed batch.
	pendingSeconds?: Set<number>;
	open: boolean;
	capture_kind: 'ebpf_activity' | 'ebpf_io';
	// Captured process facts behind this session, resolved to a row in
	// attribution_identities on flush (#78).
	identity?: IdentityFields;
};

// A persisted session as the read model returns it. Neither `woke_disk` nor the
// identity columns are stored on the row: queryIoSessions derives `woke_disk` by
// joining the session to the wake attributions that overlap it, and joins
// attribution_identities for the captured comm and recognised program (#78), so
// the timeline gets both without working either out from unrelated lists.
export type IoSessionRow = Omit<IoSession, 'id' | 'open' | 'identity' | 'pendingDatasets' | 'pendingSeconds'> & {
	id: number;
	open: number;
	woke_disk?: number;
	wake_event_ids?: number[];
	wake_evidence?: { source: string; confidence: string; detail: string | null; miss_count?: number }[];
	identity_id: number | null;
	// Null for sessions written before identities existed, or when the join misses.
	raw_process: string | null;
	known_cause: string | null;
	// Container context (#172). Null on a missed join; '' when the container was
	// not started by compose, or when the probe predates reporting them.
	container_image: string | null;
	compose_project: string | null;
	compose_service: string | null;
};

// Assign inserted session IDs only after sessions and any capture coverage commit together.
export function flushIoSessions(db: Database, sessions: IoSession[], writeCoverage?: () => void): number {
	if (sessions.length === 0) {
		writeCoverage?.();
		return 0;
	}
	const createdIds = new Map<IoSession, number>();
	const writeSessions = db.transaction(() => {
		const insert = db.prepare(`
      INSERT INTO io_sessions
        (process_name, container_id, container_name, pool, dataset,
         started_at, ended_at, read_count, write_count, sample_count, active_seconds, open,
         identity_id, capture_kind, exact_activity)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
		const update = db.prepare(`
      UPDATE io_sessions SET
        ended_at = ?, read_count = ?, write_count = ?,
        sample_count = ?, active_seconds = ?, open = ?
      WHERE id = ?
    `);
		const recordDataset = db.prepare(`
      INSERT INTO io_session_datasets (session_id, dataset, last_at)
      VALUES (?, ?, ?) ON CONFLICT(session_id, dataset) DO UPDATE
      SET last_at = MAX(io_session_datasets.last_at, excluded.last_at)
    `);
		const updateSingleDataset = db.prepare(`
      UPDATE io_sessions SET dataset = (
        SELECT CASE WHEN COUNT(*) = 1 THEN MIN(dataset) END
        FROM (SELECT dataset FROM io_session_datasets WHERE session_id = ?1 LIMIT 2)
      ) WHERE id = ?1
    `);
		for (const s of sessions) {
			let id = s.id ?? createdIds.get(s);
			if (id === undefined) {
				const identityId = s.identity ? upsertIdentity(db, s.identity, s.started_at) : null;
				const r = insert.run(
					s.process_name,
					s.container_id,
					s.container_name,
					s.pool,
					s.dataset,
					s.started_at,
					s.ended_at,
					s.read_count,
					s.write_count,
					s.sample_count,
					s.active_seconds,
					s.open ? 1 : 0,
					identityId,
					s.capture_kind,
					s.pendingSeconds ? 1 : 0,
				);
				id = Number(r.lastInsertRowid);
				createdIds.set(s, id);
				if (s.capture_kind !== 'ebpf_io') addSession(db, { ...s, identity_id: identityId });
			} else {
				const before = s.capture_kind === 'ebpf_io' ? null : storedSession(db, id);
				update.run(s.ended_at, s.read_count, s.write_count, s.sample_count, s.active_seconds, s.open ? 1 : 0, id);
				if (before) addGrowth(db, before, { ...before, ...pick(s) });
			}
			if (s.pendingDatasets?.size) {
				for (const [dataset, at] of s.pendingDatasets) recordDataset.run(id, dataset, at);
				updateSingleDataset.run(id);
			}
		}
		recordActivitySeconds(db, sessions);
		writeCoverage?.();
	});
	try {
		writeSessions();
	} catch (error) {
		// The failed transaction may have cached identities whose inserts were rolled back.
		forgetIdentityIds(db);
		throw error;
	}
	for (const [session, id] of createdIds) session.id = id;
	for (const session of sessions) {
		session.pendingDatasets?.clear();
		session.pendingSeconds?.clear();
	}
	return sessions.length;
}

// reconcileOpenIoSessions finalizes any session left open=1 by an unclean
// shutdown. Each such row is already persisted up to its last flush, so we just
// stamp it closed at its last-known ended_at. Returns the count finalized.
export function reconcileOpenIoSessions(db: Database): number {
	return Number(db.prepare('UPDATE io_sessions SET open = 0 WHERE open = 1').run().changes);
}

// Bound the rows per commit so a large backlog leaves time for polling and API requests.
const IO_SESSION_PRUNE_BATCH = 500;

// Delete expired, closed sessions one batch per turn. If the caller cancels
// between commits, the next sweep can continue from the oldest remaining row.
// A live session can have an idle gap longer than retention and still be extended.
export async function pruneIoSessions(
	db: Database,
	retentionDays: number,
	now: number = Math.floor(Date.now() / 1000),
	current: () => boolean = () => true,
): Promise<number> {
	// Alert evidence has its own rolling window even with unlimited session retention.
	db.prepare('DELETE FROM io_activity_seconds WHERE hour_start <= ? - 3600').run(now - BUSY_WINDOW_SECONDS);
	if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
	const cutoff = now - retentionDays * 86_400;
	let total = 0;
	while (true) {
		db.query(
			`DELETE FROM io_sessions WHERE id IN (
				SELECT id FROM io_sessions WHERE ended_at < ? AND open = 0 ORDER BY ended_at LIMIT ?
			)`,
		).run(cutoff, IO_SESSION_PRUNE_BATCH);
		// Count the sessions themselves, excluding their cascading dataset rows.
		const { n } = db.query<{ n: number }, []>('SELECT changes() AS n').get()!;
		total += n;
		if (n < IO_SESSION_PRUNE_BATCH) return total;
		await new Promise<void>(resolve => setImmediate(resolve));
		if (!current()) return total;
	}
}

// ── Alerts (issue #116) ──────────────────────────────────────────────────────
// User-facing alerts backing the dashboard's Alerts panel. Two writers use these
// helpers: the alerts engine (rule-derived, raised/cleared automatically) and
// code raising imperatively. A stable `key` dedups a recurring condition to one
// row. See src/poller/alerts/ for the engine and rules.

// The write shape for an alert. `key` must be globally unique — the alerts
// engine namespaces rule keys as `${rule.id}:${localKey}`; imperative callers
// pick their own stable key.
export type AlertDraft = {
	key: string;
	rule: string;
	severity: AlertSeverity;
	title: string;
	detail?: string | null;
	context?: Record<string, unknown> | null;
	// What the alert is about, and separately where it shows: a disk-scoped
	// alert can still belong in the main list.
	diskId?: number | null;
	pool?: string | null;
	surface?: AlertSurface;
};

// Severity rank for escalation checks (higher = more urgent).
const SEVERITY_RANK: Record<AlertSeverity, number> = { info: 0, warn: 1, critical: 2 };

// A re-raise this soon after a clear is the same occurrence continuing (a
// condition flapping at a threshold, or a rule un-suppressing after a probe
// blip), not a fresh incident: the ack and original raised_at are preserved so
// the user isn't re-nagged (#125).
const ACK_CONTINUITY_SECONDS = 900;

// raiseAlert upserts an alert by key. Behaviour by prior state:
//   • no row              → INSERT (created)
//   • row, but cleared    → re-activate (created). Cleared less than
//                            ACK_CONTINUITY_SECONDS ago → same occurrence
//                            continuing: ack and raised_at are preserved.
//                            Older → fresh occurrence, ack reset.
//   • row, active, differs → UPDATE content + bump updated_at (changed);
//                            a severity *escalation* also resets the ack —
//                            a warn the user acked must re-demand attention
//                            when it becomes critical. Content-only updates
//                            (and de-escalations) keep the ack.
//   • row, active, same   → no-op (idempotent — re-running an unchanged rule is free)
// `created` marks a transition into the active set; `changed` marks any write.
export function raiseAlert(
	db: Database,
	draft: AlertDraft,
	nowOverride?: number, // unix seconds; the engine passes its pass time so tests can use synthetic clocks
): { id: number; created: boolean; changed: boolean } {
	const ctx = draft.context != null ? JSON.stringify(draft.context) : null;
	const detail = draft.detail ?? null;
	return db.transaction(() => {
		const now = nowOverride ?? Math.floor(Date.now() / 1000);
		const existing = db
			.prepare(
				'SELECT id, severity, title, detail, context, disk_id, pool, surface, cleared_at FROM alerts WHERE key = ?',
			)
			.get(draft.key) as {
			id: number;
			severity: string;
			title: string;
			detail: string | null;
			context: string | null;
			disk_id: number | null;
			pool: string | null;
			surface: string;
			cleared_at: number | null;
		} | null;
		const diskId = draft.diskId ?? null;
		const pool = draft.pool ?? null;
		const surface = draft.surface ?? 'global';
		const setSubject = (id: number) =>
			db.prepare('UPDATE alerts SET disk_id=?, pool=?, surface=? WHERE id=?').run(diskId, pool, surface, id);

		if (!existing) {
			const r = db
				.prepare(
					'INSERT INTO alerts (key, rule, severity, title, detail, context, raised_at, updated_at, last_declared_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
				)
				.run(draft.key, draft.rule, draft.severity, draft.title, detail, ctx, now, now, now);
			setSubject(Number(r.lastInsertRowid));
			return { id: Number(r.lastInsertRowid), created: true, changed: true };
		}

		if (existing.cleared_at !== null) {
			// Re-raise a previously-cleared condition. Within the continuity window
			// this is the same occurrence resuming — keep ack + raised_at; after it,
			// a fresh occurrence — reset both.
			const continuation = now - existing.cleared_at < ACK_CONTINUITY_SECONDS;
			if (continuation) {
				db.prepare(
					'UPDATE alerts SET rule=?, severity=?, title=?, detail=?, context=?, updated_at=?, last_declared_at=?, cleared_at=NULL WHERE id=?',
				).run(draft.rule, draft.severity, draft.title, detail, ctx, now, now, existing.id);
			} else {
				db.prepare(
					'UPDATE alerts SET rule=?, severity=?, title=?, detail=?, context=?, raised_at=?, updated_at=?, last_declared_at=?, acked_at=NULL, cleared_at=NULL WHERE id=?',
				).run(draft.rule, draft.severity, draft.title, detail, ctx, now, now, now, existing.id);
			}
			setSubject(existing.id);
			return { id: existing.id, created: true, changed: true };
		}

		const subjectChanged = existing.disk_id !== diskId || existing.pool !== pool || existing.surface !== surface;
		if (subjectChanged) setSubject(existing.id);
		const changed =
			subjectChanged ||
			existing.severity !== draft.severity ||
			existing.title !== draft.title ||
			existing.detail !== detail ||
			existing.context !== ctx;
		if (changed) {
			const escalated = (SEVERITY_RANK[draft.severity] ?? 0) > (SEVERITY_RANK[existing.severity as AlertSeverity] ?? 0);
			db.prepare(
				`UPDATE alerts SET rule=?, severity=?, title=?, detail=?, context=?, updated_at=?, last_declared_at=?, acked_at=${escalated ? 'NULL' : 'acked_at'} WHERE id=?`,
			).run(draft.rule, draft.severity, draft.title, detail, ctx, now, now, existing.id);
		} else {
			// Idempotent content-wise, but the declaration itself is recorded — the
			// engine's clear-dwell (#125) keys off this staying fresh.
			db.prepare('UPDATE alerts SET last_declared_at=? WHERE id=?').run(now, existing.id);
		}
		return { id: existing.id, created: false, changed };
	})();
}

// clearAlert marks the active alert with this key cleared. Returns true if a row
// transitioned from active → cleared (nothing to do if already cleared/absent).
export function clearAlert(db: Database, key: string): boolean {
	const now = Math.floor(Date.now() / 1000);
	const changes = db
		.prepare('UPDATE alerts SET cleared_at=?, updated_at=? WHERE key=? AND cleared_at IS NULL')
		.run(now, now, key).changes;
	return Number(changes) > 0;
}

// clearAlertsForRule clears every active alert owned by a rule/source id and
// returns how many were cleared. This is the clear path for imperative sources
// the engine never reconciles — e.g. the poller clears `topology_change` at
// startup, since a restart is that alert's documented resolution (#125).
export function clearAlertsForRule(db: Database, rule: string): number {
	const now = Math.floor(Date.now() / 1000);
	const changes = db
		.prepare('UPDATE alerts SET cleared_at=?, updated_at=? WHERE rule=? AND cleared_at IS NULL')
		.run(now, now, rule).changes;
	return Number(changes);
}

// ackAlert marks an alert acknowledged. Returns true if it flipped unacked → acked.
export function ackAlert(db: Database, id: number): boolean {
	const now = Math.floor(Date.now() / 1000);
	const changes = db
		.prepare('UPDATE alerts SET acked_at=?, updated_at=? WHERE id=? AND acked_at IS NULL')
		.run(now, now, id).changes;
	return Number(changes) > 0;
}

export function getConfig(db: Database): Record<string, string> {
	const rows = db.prepare('SELECT key, value FROM config').all() as { key: string; value: string }[];
	return Object.fromEntries(rows.map(r => [r.key, r.value]));
}

// getWatchedDevices returns device paths of all disks with an active pool membership.
export function getWatchedDevices(db: Database): string[] {
	return (
		db.prepare('SELECT device FROM pool_memberships WHERE left_at IS NULL').all() as {
			device: string;
		}[]
	).map(r => r.device);
}
