import type { Database } from 'bun:sqlite';

// The set of ZFS pools SpinWatch monitors. A pool is monitored when it has at
// least one active rotational (spinning) member — the probe filters /drives to
// rotational devices, so a pool present in pool_memberships is rotational by
// construction. SSD-only pools (e.g. an all-flash app pool) never register a
// disk here and are therefore excluded.
//
// Every pool-scoped alert rule gates on this. Without it, sources that see the
// whole system rather than just monitored drives — the probe's /pools health
// snapshot, io_sessions, wake_attributions — leak SSD pools into alerts (an
// all-flash pool would wrongly trip pool_appdata or pool_health).
//
// TODO(#143): the Settings pool-monitoring section will let the user disable a
// rotational pool (and the probe will stop observing disabled pools entirely).
// When it lands, this becomes "rotational-by-default minus user-disabled".
export function monitoredPools(db: Database): Set<string> {
	const rows = db.prepare("SELECT DISTINCT pool FROM pool_memberships WHERE left_at IS NULL AND pool != ''").all() as {
		pool: string;
	}[];
	return new Set(rows.map(r => r.pool));
}
