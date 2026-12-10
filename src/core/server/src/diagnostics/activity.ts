import type { Database } from 'bun:sqlite';
import { ACTOR_SOURCES, CAUSE_SOURCES, DIAGNOSTIC_HISTORY_DAYS } from '@spinwatch/shared';
import { getConfig } from '../db';
import { getCaptureCoverage } from '../db/queries/captureCoverage';
import { ATTRIBUTION_FAILURES_KEY, readAttributionFailures } from '../poller/attribution-health';
import { causeGuidanceId } from '../poller/attribution/causes/guidance';
import { readConfig } from '../poller/loop/config';
import type { DiagnosticAlias } from './aliases';

const MAX_WAKES = 30;
const MAX_WAKE_DISKS = 64;
const MAX_CAUSES = 12;
const MAX_SESSIONS = 100;
const CONFIDENCE = ['high', 'medium', 'low', 'unknown'] as const;
const SOURCES = [...ACTOR_SOURCES, ...CAUSE_SOURCES] as const;
const RELATIONS = ['tie', 'flush'] as const;
export const CAPTURE_ENUMS = ['fanotify', 'ebpf_activity', 'ebpf'] as const;
export const ACTIVITY_ENUMS = [...CONFIDENCE, ...SOURCES, ...RELATIONS] as const;
export const CAPTURE_VERDICT_ENUMS = ['ok', 'partial', 'failed'] as const;
export const WRITER_TRACING_ENUMS = ['off', 'on', 'unsupported', 'failed', 'partial'] as const;

type WakeRow = { id: number; woken_at: number; pool: string };
type WakeDiskRow = {
	disk_id: number;
	io_sampled: number;
	io_reset: number;
	io_reads: number | null;
	io_writes: number | null;
	io_sectors_read: number | null;
	io_sectors_written: number | null;
	io_ticks: number | null;
	io_window_from: number | null;
	io_window_to: number | null;
};
type CauseRow = {
	source: string;
	process_name: string;
	pool: string;
	dataset: string | null;
	identity_id: number | null;
	confidence: string;
	score: number | null;
	is_primary: number;
	relation: string | null;
	read_count: number;
	write_count: number;
	first_event_at: number;
	last_event_at: number;
};
type SessionRow = {
	pool: string;
	dataset: string | null;
	identity_id: number | null;
	started_at: number;
	ended_at: number;
	read_count: number;
	write_count: number;
	sample_count: number;
	active_seconds: number;
	open: number;
	capture_kind: string;
};

function knownValue<T extends string>(values: readonly T[], value: string | null): T | undefined {
	return values.find(known => known === value);
}

function numberOrNull(value: unknown) {
	return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function relativeSeconds(value: number | null, reference: number) {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value - reference : null;
}

function watchPathCount(raw: string | undefined) {
	if (!raw) return null;
	try {
		const paths: unknown = JSON.parse(raw);
		return Array.isArray(paths) ? paths.length : paths === null ? 0 : null;
	} catch {
		return null;
	}
}

export function collectDiagnosticActivity(db: Database, alias: DiagnosticAlias, now: number) {
	const since = now - DIAGNOSTIC_HISTORY_DAYS * 86_400;
	const wakes = db
		.query<WakeRow, [number, number, number]>(
			`SELECT id, woken_at, pool FROM wake_events
			 WHERE woken_at BETWEEN ? AND ? ORDER BY woken_at DESC, id DESC LIMIT ?`,
		)
		.all(since, now, MAX_WAKES + 1);
	const wakeDisks = db.query<WakeDiskRow, [number, number]>(
		`SELECT disk_id, io_sampled, io_reset, io_reads, io_writes, io_sectors_read,
		        io_sectors_written, io_ticks, io_window_from, io_window_to
		 FROM wake_event_disks WHERE wake_event_id = ? ORDER BY disk_id LIMIT ?`,
	);
	const causes = db.query<CauseRow, [number, number]>(
		`SELECT source, process_name, pool, dataset, identity_id, confidence, score,
		        is_primary, relation, read_count, write_count, first_event_at, last_event_at
		 FROM wake_attributions WHERE wake_event_id = ? ORDER BY is_primary DESC, score DESC, id LIMIT ?`,
	);
	const sessions = db
		.query<SessionRow, [number, number, number]>(
			`SELECT pool, dataset, identity_id, started_at, ended_at, read_count, write_count,
			        sample_count, active_seconds, open, capture_kind
			 FROM io_sessions WHERE capture_kind <> 'ebpf_io' AND ended_at BETWEEN ? AND ? ORDER BY ended_at DESC, id DESC LIMIT ?`,
		)
		.all(since, now, MAX_SESSIONS + 1);

	const config = getConfig(db);
	const pollConfig = readConfig(db);
	const coverage = getCaptureCoverage(db, now);
	return {
		window_days: DIAGNOSTIC_HISTORY_DAYS,
		collection: {
			file_attribution_enabled: pollConfig.fatraceEnabled,
			continuous_attribution_enabled: config.continuous_attribution_enabled === 'true',
			poll_interval_seconds: pollConfig.pollIntervalSeconds,
			wake_window_seconds: pollConfig.attributionWindowSeconds,
			watch_path_count: watchPathCount(config.daemon_fatrace_paths),
			capture: knownValue(CAPTURE_ENUMS, config.capture_backend ?? null) ?? null,
			probe_compatible: config.probe_compat_ok === '1' ? true : config.probe_compat_ok === '0' ? false : null,
			consecutive_query_failures: readAttributionFailures(config[ATTRIBUTION_FAILURES_KEY]),
			capture_verdict: knownValue(CAPTURE_VERDICT_ENUMS, coverage.status?.verdict ?? null) ?? null,
			missing_hook_count: coverage.status ? coverage.status.missing_hooks.length : null,
			writer_tracing: knownValue(WRITER_TRACING_ENUMS, coverage.status?.writer_tracing ?? null) ?? null,
		},
		capture_coverage: coverage.pools.map(({ pool, streams }) => ({ pool: alias('pool', pool), ...streams })),
		wakes_truncated: wakes.length > MAX_WAKES,
		wakes: wakes.slice(0, MAX_WAKES).map(wake => {
			const disks = wakeDisks.all(wake.id, MAX_WAKE_DISKS + 1);
			const attributions = causes.all(wake.id, MAX_CAUSES + 1);
			return {
				id: alias('wake', wake.id),
				pool: alias('pool', wake.pool),
				age_minutes: Math.floor((now - wake.woken_at) / 60),
				disks_truncated: disks.length > MAX_WAKE_DISKS,
				disks: disks.slice(0, MAX_WAKE_DISKS).map(disk => ({
					id: alias('disk', disk.disk_id),
					sampled: disk.io_sampled === 1,
					counter_reset: disk.io_reset === 1,
					reads: numberOrNull(disk.io_reads),
					writes: numberOrNull(disk.io_writes),
					sectors_read: numberOrNull(disk.io_sectors_read),
					sectors_written: numberOrNull(disk.io_sectors_written),
					io_ticks: numberOrNull(disk.io_ticks),
					sample_start_offset_seconds: relativeSeconds(disk.io_window_from, wake.woken_at),
					sample_end_offset_seconds: relativeSeconds(disk.io_window_to, wake.woken_at),
				})),
				attributions_truncated: attributions.length > MAX_CAUSES,
				attributions: attributions.slice(0, MAX_CAUSES).map(cause => ({
					source: knownValue(SOURCES, cause.source) ?? 'unknown',
					catalog_cause: causeGuidanceId(cause.source, cause.process_name),
					process: alias('process', cause.identity_id),
					pool: alias('pool', cause.pool),
					dataset: alias('dataset', cause.dataset),
					confidence: knownValue(CONFIDENCE, cause.confidence) ?? 'unknown',
					score: numberOrNull(cause.score),
					primary: cause.is_primary === 1,
					relation: knownValue(RELATIONS, cause.relation) ?? null,
					reads: numberOrNull(cause.read_count),
					...(cause.source === 'txg_writer'
						? { txg_commits: numberOrNull(cause.write_count) }
						: { writes: numberOrNull(cause.write_count) }),
					first_event_offset_seconds: relativeSeconds(cause.first_event_at, wake.woken_at),
					last_event_offset_seconds: relativeSeconds(cause.last_event_at, wake.woken_at),
				})),
			};
		}),
		io_sessions_truncated: sessions.length > MAX_SESSIONS,
		io_sessions: sessions.slice(0, MAX_SESSIONS).map(session => ({
			pool: alias('pool', session.pool),
			dataset: alias('dataset', session.dataset),
			process: alias('process', session.identity_id),
			last_sample_age_minutes: Math.floor((now - session.ended_at) / 60),
			duration_seconds: numberOrNull(Math.max(0, session.ended_at - session.started_at)),
			capture: knownValue(CAPTURE_ENUMS, session.capture_kind) ?? null,
			active_seconds: numberOrNull(session.active_seconds),
			samples: numberOrNull(session.sample_count),
			reads: numberOrNull(session.read_count),
			writes: numberOrNull(session.write_count),
			open: session.open === 1,
		})),
	};
}
