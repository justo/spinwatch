import type { Database } from 'bun:sqlite'

// Upsert config key/value pairs, stamping updated_at on each.
export function upsertConfig(db: Database, entries: Record<string, string>): void {
  const stmt = db.prepare(
    'INSERT INTO config (key,value,updated_at) VALUES (?,?,unixepoch()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at',
  )
  for (const [k, v] of Object.entries(entries)) stmt.run(k, v)
}

// Update a disk's label. Pool/device changes are handled server-side by the
// poll loop's registerDisk, not here.
export function updateDeviceLabel(db: Database, id: string | number, label: string): void {
  db.prepare('UPDATE disks SET label=? WHERE id=?').run(label, id)
}
