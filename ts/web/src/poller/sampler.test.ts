import { describe, test, expect } from 'bun:test'
import { buildPoolGroups, readContinuousConfig } from './sampler'
import { openMemoryDb } from '../db'
import type { ProbeEvent } from './probe-client'

const MOUNT_TABLE = {
  '/mnt/tank': 'tank',
  '/mnt/tank/media': 'tank/media',
  '/mnt/pool2': 'pool2',
}

function ev(p: Partial<ProbeEvent> & { path: string }): ProbeEvent {
  return {
    process: 'jellyfin',
    pid: 100,
    op: 'read',
    at: new Date(1000 * 1000).toISOString(),
    ...p,
  }
}

describe('buildPoolGroups', () => {
  test('empty input → empty output', () => {
    expect(buildPoolGroups([], MOUNT_TABLE)).toEqual([])
  })

  test('derives pool from dataset and groups by identity+pool', () => {
    const groups = buildPoolGroups(
      [
        ev({ path: '/mnt/tank/media/a.mkv', process: 'jellyfin' }),
        ev({ path: '/mnt/tank/media/b.mkv', process: 'jellyfin' }),
        ev({ path: '/mnt/pool2/backup', process: 'rsync' }),
      ],
      MOUNT_TABLE,
    )

    expect(groups.length).toBe(2)
    const jelly = groups.find((g) => g.process_name === 'jellyfin')!
    expect(jelly.pool).toBe('tank')
    expect(jelly.readCount).toBe(2) // both media reads collapse
    const rsync = groups.find((g) => g.process_name === 'rsync')!
    expect(rsync.pool).toBe('pool2')
  })

  test('a process touching N datasets in one pool is one group (dataset is metadata)', () => {
    const groups = buildPoolGroups(
      [
        ev({ path: '/mnt/tank/media/a.mkv', process: 'smbd' }),
        ev({ path: '/mnt/tank/file', process: 'smbd' }),
      ],
      MOUNT_TABLE,
    )
    expect(groups.length).toBe(1)
    expect(groups[0]!.pool).toBe('tank')
    expect(groups[0]!.readCount).toBe(2)
  })

  test('events outside any ZFS mount are dropped (no pool)', () => {
    const groups = buildPoolGroups(
      [ev({ path: '/var/log/syslog', process: 'rsyslogd' })],
      MOUNT_TABLE,
    )
    expect(groups).toEqual([])
  })
})

describe('readContinuousConfig', () => {
  test('defaults: feature off', () => {
    const db = openMemoryDb()
    const cfg = readContinuousConfig(db)
    expect(cfg.enabled).toBe(false)
    expect(cfg.sessionGapSeconds).toBe(120)
    expect(cfg.sampleIntervalSeconds).toBe(10)
    expect(cfg.retentionDays).toBe(7)
  })

  test('reads enabled + overrides from config', () => {
    const db = openMemoryDb()
    db.prepare("UPDATE config SET value='true' WHERE key='continuous_attribution_enabled'").run()
    db.prepare("UPDATE config SET value='300' WHERE key='session_gap_seconds'").run()
    const cfg = readContinuousConfig(db)
    expect(cfg.enabled).toBe(true)
    expect(cfg.sessionGapSeconds).toBe(300)
  })
})
