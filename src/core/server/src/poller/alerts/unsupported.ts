import type { Database } from 'bun:sqlite';

// Disks whose latest reading is UNSUPPORTED (#356): a non-ATA drive whose power
// state is never read, so no sleep rule can say anything about it.
export function unsupportedDiskIds(db: Database): Set<number> {
	const rows = db
		.prepare(
			`SELECT d.id FROM disks d
        WHERE (SELECT tier FROM disk_states WHERE disk_id = d.id ORDER BY recorded_at DESC LIMIT 1) = 'unsupported'`,
		)
		.all() as { id: number }[];
	return new Set(rows.map(r => r.id));
}
