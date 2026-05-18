import { useEffect, useState } from 'react'
import { NavLink } from 'react-router-dom'
import { api } from '../api'
import type { DaemonStatus } from '../api'

const NAV = [
  { to: '/',         label: 'Dashboard', icon: 'dashboard' },
  { to: '/events',   label: 'Events',    icon: 'events'    },
  { to: '/drives',   label: 'Drives',    icon: 'drives'    },
  { to: '/timeline', label: 'Timeline',  icon: 'timeline'  },
  { to: '/settings', label: 'Settings',  icon: 'settings'  },
  { to: '/logs',     label: 'Logs',      icon: 'logs'      },
  { to: '/debug',    label: 'Debug',     icon: 'debug'     },
]

function NavIcon({ name }: { name: string }) {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none"
      stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
      style={{ flexShrink: 0 }}>
      {name === 'dashboard' && <>
        <rect x="3" y="3" width="7" height="7" rx="1"/>
        <rect x="14" y="3" width="7" height="7" rx="1"/>
        <rect x="3" y="14" width="7" height="7" rx="1"/>
        <rect x="14" y="14" width="7" height="7" rx="1"/>
      </>}
      {name === 'events' && <>
        <polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>
      </>}
      {name === 'drives' && <>
        <ellipse cx="12" cy="5" rx="9" ry="3"/>
        <path d="M21 5v6c0 1.66-4.03 3-9 3S3 12.66 3 11V5"/>
        <path d="M21 11v6c0 1.66-4.03 3-9 3S3 18.66 3 17v-6"/>
      </>}
      {name === 'timeline' && <>
        <line x1="3" y1="6" x2="21" y2="6"/>
        <line x1="3" y1="12" x2="16" y2="12"/>
        <line x1="3" y1="18" x2="12" y2="18"/>
      </>}
      {name === 'logs' && <>
        <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/>
        <polyline points="14 2 14 8 20 8"/>
        <line x1="8" y1="13" x2="16" y2="13"/>
        <line x1="8" y1="17" x2="16" y2="17"/>
      </>}
      {name === 'debug' && <>
        <polyline points="4 17 10 11 4 5"/>
        <line x1="12" y1="19" x2="20" y2="19"/>
      </>}
      {name === 'settings' && <>
        <circle cx="12" cy="12" r="3"/>
        <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/>
      </>}
    </svg>
  )
}

function fmtAgo(s: number) {
  if (s < 60)   return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  return `${Math.floor(s / 3600)}h ago`
}

export function Sidebar() {
  const [status, setStatus] = useState<DaemonStatus | null>(null)

  useEffect(() => {
    const check = () => api.getDaemonStatus().then(setStatus).catch(() => setStatus(null))
    check()
    const id = setInterval(check, 30_000)
    return () => clearInterval(id)
  }, [])

  const isOnline = status?.online === true
  const detail   = status && !status.online
    ? (status.last_seen_at ? fmtAgo(status.seconds_ago!) : 'not connected')
    : null

  return (
    <nav className="sidebar">
      <div className="sidebar-brand">SpinWatch</div>

      <div className="sidebar-nav">
        {NAV.map(({ to, label, icon }) => (
          <NavLink key={to} to={to} end={to === '/'} className={({ isActive }) => isActive ? 'active' : ''}>
            <NavIcon name={icon} />
            {label}
          </NavLink>
        ))}
      </div>

      <div className="sidebar-footer">
        <span className={`daemon-dot ${isOnline ? 'online' : 'offline'}`} />
        {isOnline ? 'monitor online' : `monitor · ${detail ?? 'connecting…'}`}
      </div>
    </nav>
  )
}
