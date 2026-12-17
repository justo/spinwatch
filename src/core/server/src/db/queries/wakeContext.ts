import { UNNAMED_READ } from '../../poller/attribution/transport';
import type { PossibleCause } from '@spinwatch/shared';
import type { Database } from 'bun:sqlite';
import { SMART_TEST_PROCESS, smartTestType } from '../../schedules/smartTest';
import { annotate, attributionActivity } from '../../schedules/annotate';
import { ZFS_KIND_GUIDANCE, zfsAttributionLabel } from '../../poller/attribution/causes/zfs';
import { SNAPSHOT_OP_LABEL } from '../../poller/attribution/causes/snapshot';

type Observation = {
	id: number;
	wake_event_id: number;
	pool: string;
	woken_at: number;
	first_event_at: number;
	last_event_at: number;
	process_name: string;
	raw_process_name: string | null;
	source: PossibleCause['source'] | 'txg';
	dataset: string | null;
	detail: string | null;
};

const maintenance = new Set(Object.keys(ZFS_KIND_GUIDANCE).map(zfsAttributionLabel));
const snapshots = new Set(Object.values(SNAPSHOT_OP_LABEL));
// Keep the usual 30-second attribution window as an upper bound even when
// the operator requests a longer journal history.
const RECENT_SECONDS = 30;

// Read only the selected wakes. Context never becomes primary or changes
// the attribution totals. Suppress it when an actor was found on retry.
export function wakeContext(db: Database, ids: number[]) {
	const result = new Map<number, { observation: Observation; cause: PossibleCause }>();
	if (!ids.length) return result;
	const observations = db
		.query<Observation, [string, number, string]>(`
		SELECT a.id,a.wake_event_id,we.pool,we.woken_at,a.first_event_at,a.last_event_at,
		       a.process_name,a.raw_process_name,a.source,a.dataset,a.detail
		FROM wake_events we JOIN wake_attributions a ON a.wake_event_id=we.id
		WHERE we.id IN (SELECT value FROM json_each(?)) AND (we.pool=a.pool OR (we.pool='' AND a.pool IS NULL AND a.source='journal'))
		  AND ((a.is_primary=0 AND a.source IN ('journal','zfs')) OR (a.is_primary=1 AND a.source='txg'))
		  AND a.confidence IN ('medium','high')
		  AND a.last_event_at BETWEEN we.woken_at - ? AND we.woken_at
		  AND NOT EXISTS (SELECT 1 FROM wake_attributions p WHERE p.wake_event_id=we.id
		                  AND (p.is_primary=1 OR p.relation='tie') AND p.source <> 'txg' AND NOT (p.source='zfs' AND p.process_name=?))
		ORDER BY a.source='txg', a.last_event_at DESC, a.id
	`)
		.all(JSON.stringify(ids), RECENT_SECONDS, UNNAMED_READ);
	const specific = observations.filter(a =>
		a.source === 'journal'
			? a.process_name === SMART_TEST_PROCESS && smartTestType(a.raw_process_name) !== null
			: a.source === 'txg' || maintenance.has(a.process_name) || snapshots.has(a.process_name),
	);
	for (const { scheduled, ...a } of annotate<Observation>(db, specific, row =>
		row.source === 'journal' ? null : attributionActivity(row),
	)) {
		// A nearby schedule can explain a generic metadata flush, but only
		// weakly. An observed operation always takes precedence.
		if (a.source === 'txg') {
			if (
				!result.has(a.wake_event_id) &&
				scheduled?.kind === 'snapshot' &&
				a.woken_at - scheduled.fired_at <= RECENT_SECONDS
			) {
				result.set(a.wake_event_id, {
					observation: a,
					cause: {
						source: 'zfs',
						name: SNAPSHOT_OP_LABEL.create,
						confidence: 'low',
						schedule_only: true,
						detail: `${scheduled.name} was due ${a.woken_at - scheduled.fired_at}s before wake · schedule only`,
					},
				});
			}
			continue;
		}
		const snapshot = snapshots.has(a.process_name);
		if (snapshot && a.dataset && a.dataset.split('/')[0] !== a.pool) continue;
		const existing = result.get(a.wake_event_id);
		const confidence = snapshot && scheduled?.kind !== 'snapshot' ? 'low' : 'medium';
		if (existing && (existing.cause.confidence === 'medium' || confidence === 'low')) continue;
		const age = a.woken_at - a.last_event_at;
		const basis = a.source === 'journal' ? 'Journal' : snapshot ? 'ZFS snapshot event' : 'ZFS maintenance sample';
		const detail = [
			a.detail,
			basis + (age ? ` ${age}s before wake` : ' at wake'),
			// A cron entry can have the right SMART test type but target another disk.
			// The journal invocation itself is the device-scoped evidence.
			a.source === 'zfs' && scheduled && `Schedule match · ${scheduled.name}`,
		]
			.filter(Boolean)
			.join(' · ');
		result.set(a.wake_event_id, {
			observation: a,
			cause: { source: a.source, name: a.process_name, confidence, detail },
		});
	}
	return result;
}
