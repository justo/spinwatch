import type { ReactNode } from 'react'

type Tone = 'ok' | 'warn' | 'alert'

interface StatPillProps {
  label: string
  value: ReactNode
  unit?: string
  tone?: Tone
}

export function StatPill({ label, value, unit, tone }: StatPillProps) {
  return (
    <div className="sw-statpill">
      <div className="eyebrow">{label}</div>
      <div className="sw-statpill-val">
        <span className={'sw-num' + (tone ? ' sw-num--' + tone : '')}>{value}</span>
        {unit && <span className="sw-unit">{unit}</span>}
      </div>
    </div>
  )
}
