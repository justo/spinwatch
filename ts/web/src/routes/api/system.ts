import { Hono } from 'hono'
import { readFileSync } from 'fs'
import os from 'os'
import type { Database } from 'bun:sqlite'
import { getDaemonStatus } from '../../db/queries/daemon'

// Host identity, read from the mounted host filesystem when available, falling
// back to the container's own view.
function systemInfo() {
  let hostname: string | null = null
  try {
    hostname = readFileSync('/host/etc/hostname', 'utf-8').trim()
  } catch {
    /* fallback */
  }
  if (!hostname) hostname = os.hostname()

  let os_version: string | null = null
  try {
    const fields: Record<string, string> = {}
    for (const line of readFileSync('/host/etc/os-release', 'utf-8').split('\n')) {
      const m = line.match(/^([A-Z_]+)="?([^"\n]*)"?$/)
      if (m && m[1]) fields[m[1]] = m[2] ?? ''
    }
    os_version = fields.PRETTY_NAME ?? null
  } catch {
    /* not available */
  }

  return {
    hostname,
    os_version,
    app_version: process.env.SPINWATCH_VERSION ?? '0.0.1',
    app_commit: process.env.SPINWATCH_COMMIT ?? 'dev',
  }
}

export function systemRoutes(db: Database) {
  const app = new Hono()

  app.get('/system', (c) => c.json(systemInfo()))

  app.get('/daemon', (c) => c.json(getDaemonStatus(db)))

  return app
}
