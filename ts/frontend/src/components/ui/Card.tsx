import type { ReactNode } from 'react'

interface CardProps {
  title: string
  meta?: ReactNode
  accent?: boolean
  children: ReactNode
}

export function Card({ title, meta, accent, children }: CardProps) {
  return (
    <section className={'sw-card' + (accent ? ' sw-card--accent' : '')}>
      <header className="sw-card-head">
        <span className="eyebrow">{title}</span>
        {meta != null && <span className="sw-card-meta">{meta}</span>}
      </header>
      <div className="sw-card-body">{children}</div>
    </section>
  )
}
