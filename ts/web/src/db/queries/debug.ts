import type { Database } from 'bun:sqlite'

// Raw table dumps for the debug endpoint — most-recent rows from each table.
export function dumpTables(db: Database): Record<string, unknown[]> {
  return {
    disks:             db.prepare('SELECT * FROM disks ORDER BY id DESC LIMIT 200').all(),
    pool_memberships:  db.prepare('SELECT * FROM pool_memberships ORDER BY id DESC LIMIT 200').all(),
    disk_states:       db.prepare('SELECT * FROM disk_states ORDER BY recorded_at DESC LIMIT 200').all(),
    wake_events:       db.prepare('SELECT * FROM wake_events ORDER BY woken_at DESC LIMIT 100').all(),
    wake_event_disks:  db.prepare('SELECT * FROM wake_event_disks ORDER BY wake_event_id DESC LIMIT 200').all(),
    wake_attributions: db.prepare('SELECT * FROM wake_attributions ORDER BY id DESC LIMIT 200').all(),
    daemon_status:     db.prepare('SELECT * FROM daemon_status').all(),
    config:            db.prepare('SELECT * FROM config ORDER BY key').all(),
  }
}
