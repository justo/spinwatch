import type { Database } from 'bun:sqlite';
import { disabledPools } from '../../db/queries/poolMonitoring';

// The ZFS pools SpinWatch monitors: those with at least one active rotational
// member, less any the operator switched off in Settings (#143). The probe
// filters /drives to rotational devices, so a pool present in pool_memberships
// is rotational by construction, and an all-flash pool never registers a disk.
//
// Every pool-scoped rule gates on this. Without it, sources that see the whole
// system rather than just monitored drives — the probe's /pools snapshot,
// io_sessions, wake_attributions — leak SSD pools into alerts.
export function monitoredPools(db: Database): Set<string> {
	const rows = db.prepare("SELECT DISTINCT pool FROM pool_memberships WHERE left_at IS NULL AND pool != ''").all() as {
		pool: string;
	}[];
	const disabled = disabledPools(db);
	return new Set(rows.map(row => row.pool).filter(pool => !disabled.has(pool)));
}
