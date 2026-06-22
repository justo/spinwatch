// Component preview registry for the design → code loop. Each entry renders one
// app component in isolation, keyed to match a design card in the bundle's
// manifest (preview/<key>.html). `scripts/design/screenshots.ts <key>` captures
// the element tagged `data-shot="<key>"` here next to the design original, so drift
// is visible side-by-side. Add an entry per component as you bring it onto the
// design system — this is preview scaffolding, not production wiring.
import { useLayoutEffect, type ReactNode } from 'react'
import type { TimelineSegment, TimelineProcessEvent, TimelineWakeEvent } from '@spinwatch/shared'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Card } from '../components/ui/Card'
import { StatPill } from '../components/ui/StatPill'
import { AlertList } from '../components/AlertList'
import { DriveTimelinePanel } from '../components/timeline/DriveTimelinePanel'
import { HOUR } from '../components/timeline/lib/timeWindow'
import { useStore } from '../store'

// Deterministic 24h history exercising every power state, for the panel preview.
const DTP_NOW = Date.UTC(2026, 4, 31, 14, 32) // fixed wall clock → stable screenshots
const DTP_WINDOW = { start: DTP_NOW - 24 * HOUR, end: DTP_NOW }
const DTP_SERIAL = 'PREVIEW-SDA'
const seg = (fromH: number, toH: number | null, state: string): TimelineSegment => ({
  startedAt: DTP_NOW - fromH * HOUR,
  endedAt: toH === null ? null : DTP_NOW - toH * HOUR,
  state,
})
const DTP_SEGMENTS: TimelineSegment[] = [
  seg(24, 20, 'sleep'),
  seg(20, 19.5, 'active'),
  seg(19.5, 19, 'idle'),
  seg(19, 12, 'sleep'),
  seg(12, 11, 'unknown'),
  seg(11, 6, 'sleep'),
  seg(6, 5.5, 'standby'),
  seg(5.5, 1, 'sleep'),
  seg(1, null, 'active'),
]

// Wake markers at a couple of the spin-ups above, varying confidence.
const DTP_WAKES: TimelineWakeEvent[] = [
  { at: DTP_NOW - 20 * HOUR, waker: 'foobar', confidence: 'high' },
  { at: DTP_NOW - 5.5 * HOUR, waker: 'pool2-app', confidence: 'medium' },
  { at: DTP_NOW - 1 * HOUR, waker: 'syncthing', confidence: 'low' },
]

// Pool-grained IO sessions feeding the activity sparkline + process track. A few
// overlap so lane packing and concurrency intensity are both exercised.
const proc = (id: number, fromH: number, toH: number | null, process: string, container: string | null): TimelineProcessEvent => ({
  id, pool: 'tank', process, containerName: container,
  startedAt: DTP_NOW - fromH * HOUR,
  endedAt: toH === null ? null : DTP_NOW - toH * HOUR,
  activeSeconds: Math.round((fromH - (toH ?? 0)) * 3600 * 0.4),
  readCount: id * 137, writeCount: id * 19, open: toH === null,
})
const DTP_ACTIVITY: TimelineProcessEvent[] = [
  proc(1, 20, 19.4, 'rsync', null),
  proc(2, 19.6, 19, 'smbd', 'pool2-app'),
  proc(3, 6, 5.3, 'scrub', null),
  proc(4, 5.6, 4.8, 'zfs-recv', 'backup'),
  proc(5, 1, null, 'syncthing', 'syncthing'),
]

const DTP_GROUP = 'preview'

function DriveTimelinePanelPreview() {
  // Seed the fixture + group view before first paint so the panel renders bands.
  useLayoutEffect(() => {
    useStore.setState((s) => ({
      history: { ...s.history, [DTP_SERIAL]: { segments: DTP_SEGMENTS, wakeEvents: DTP_WAKES } },
      activityByPool: { ...s.activityByPool, tank: DTP_ACTIVITY },
      views: { ...s.views, [DTP_GROUP]: { ...DTP_WINDOW, preset: '24h', hoverTime: null, hoverOrigin: null } },
    }))
  }, [])
  return (
    <div style={{ width: 880 }}>
      <DriveTimelinePanel
        serial={DTP_SERIAL}
        dev="/dev/sda"
        pool="tank"
        model="WDC WD4003FFBX"
        size="3.6T"
        group={DTP_GROUP}
        now={DTP_NOW}
        activePreset="24h"
      />
    </div>
  )
}

export interface PreviewEntry {
  key: string
  label: string
  node: ReactNode
}

const row: React.CSSProperties = { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }

export const registry: PreviewEntry[] = [
  {
    key: 'badges',
    label: 'Badges',
    node: (
      <div style={row}>
        <Badge tone="ok">online</Badge>
        <Badge tone="warn">standby</Badge>
        <Badge tone="alert">error</Badge>
        <Badge tone="info">scrub</Badge>
        <Badge>idle</Badge>
      </div>
    ),
  },
  {
    key: 'buttons',
    label: 'Buttons',
    node: (
      <div style={row}>
        <Button variant="primary">Wake pool</Button>
        <Button variant="secondary">Poll now</Button>
        <Button variant="ghost">Cancel</Button>
      </div>
    ),
  },
  {
    key: 'card',
    label: 'Card',
    node: (
      <Card title="POOL · tank" meta="DEGRADED" accent>
        <div style={{ display: 'flex', gap: 24 }}>
          <StatPill label="Drives" value="012" />
          <StatPill label="Wakes 24h" value="312" tone="warn" />
          <StatPill label="Alerts" value="001" tone="alert" />
        </div>
      </Card>
    ),
  },
  {
    key: 'alerts',
    label: 'Alerts',
    node: <AlertList />,
  },
  {
    key: 'drive-timeline-panel',
    label: 'Drive timeline panel',
    node: <DriveTimelinePanelPreview />,
  },
]
