import type { ReactNode } from 'react'

type Tone = 'ok' | 'warn' | 'alert' | 'info' | 'neutral'

interface BadgeProps {
  tone?: Tone
  children: ReactNode
}

export function Badge({ tone = 'neutral', children }: BadgeProps) {
  return (
    <span className={'sw-badge sw-badge--' + tone}>
      {tone !== 'neutral' && <span className="sw-badge-dot" />}
      {children}
    </span>
  )
}
