// Component preview registry for the design → code loop. Each entry renders one
// app component in isolation, keyed to match a design card in the bundle's
// manifest (preview/<key>.html). `scripts/design/screenshots.ts <key>` captures
// the element tagged `data-shot="<key>"` here next to the design original, so drift
// is visible side-by-side. Add an entry per component as you bring it onto the
// design system — this is preview scaffolding, not production wiring.
import type { ReactNode } from 'react'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Card } from '../components/ui/Card'
import { StatPill } from '../components/ui/StatPill'
import { AlertList } from '../components/AlertList'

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
]
