import { useEffect, useState, type ReactNode } from 'react'
import { useLocation } from 'react-router-dom'

interface ScreenMeta {
  title: string
  subtitle: string
}

const SCREENS: Record<string, ScreenMeta> = {
  '/':            { title: 'Dashboard',    subtitle: 'Drive power overview' },
  '/drives':      { title: 'Drives',       subtitle: 'Per-disk detail' },
  '/timeline':    { title: 'Timeline',     subtitle: '24-hour power history' },
  '/settings':    { title: 'Settings',     subtitle: 'Power & polling' },
  '/probe/logs':  { title: 'Probe · Logs', subtitle: 'Live probe log' },
  '/events':      { title: 'Events',       subtitle: 'Wake events' },
  '/debug':       { title: 'Debug',        subtitle: 'Raw inspector' },
}

const FALLBACK: ScreenMeta = { title: 'SpinWatch', subtitle: 'Disk sleep monitor' }

function formatClock(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  const time = `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}Z`
  const date = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`
  return `${time} · ${date}`
}

function useUtcClock(): string {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(id)
  }, [])
  return formatClock(now)
}

export function TopBar({ actions }: { actions?: ReactNode }) {
  const { pathname } = useLocation()
  const screen = SCREENS[pathname] ?? FALLBACK
  const clock = useUtcClock()

  return (
    <header className="sw-topbar">
      <div>
        <div className="eyebrow">SPINWATCH / {screen.title.toUpperCase()}</div>
        <h1 className="sw-topbar-title">{screen.subtitle}</h1>
      </div>
      <div className="sw-topbar-actions">
        {actions}
        <span className="sw-clock numeric">{clock}</span>
      </div>
    </header>
  )
}
