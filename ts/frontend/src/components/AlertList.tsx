type AlertTone = 'alert' | 'warn' | 'info'

interface Alert {
  tone: AlertTone
  title: string
  detail: string
  ts: string
}

// Static placeholder data — there is no alerts endpoint yet.
const ALERTS: Alert[] = [
  { tone: 'alert', title: 'SMART read-error on ada3', detail: 'delta +47 since last poll · /dev/ada3', ts: '2m ago' },
  { tone: 'warn',  title: 'High wake frequency on ada1', detail: '312 wakes in 24h · threshold 100/24h', ts: '14m ago' },
  { tone: 'info',  title: 'Pool tank scrub started', detail: 'eta 4h 12m · 0.3% complete', ts: '1h ago' },
  { tone: 'warn',  title: 'Drive ada3 temp peak 52°C', detail: 'sustained > 50°C for 8m', ts: '3h ago' },
]

function AlertIcon({ tone }: { tone: AlertTone }) {
  const common = {
    width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', strokeWidth: 2,
    strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const,
  }
  if (tone === 'alert') {
    return (
      <svg className="sw-alert__ic" {...common}>
        <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
        <line x1="12" y1="9" x2="12" y2="13" />
        <line x1="12" y1="17" x2="12.01" y2="17" />
      </svg>
    )
  }
  if (tone === 'warn') {
    return (
      <svg className="sw-alert__ic" {...common}>
        <circle cx="12" cy="12" r="10" />
        <line x1="12" y1="8" x2="12" y2="12" />
        <line x1="12" y1="16" x2="12.01" y2="16" />
      </svg>
    )
  }
  return (
    <svg className="sw-alert__ic" {...common}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4M12 8h.01" />
    </svg>
  )
}

export function AlertList() {
  return (
    <div className="sw-alerts">
      {ALERTS.map((a, i) => (
        <div key={i} className={'sw-alert sw-alert--' + a.tone}>
          <AlertIcon tone={a.tone} />
          <div className="sw-alert__body">
            <div className="sw-alert__title">{a.title}</div>
            <div className="sw-alert__det">{a.detail}</div>
          </div>
          <div className="sw-alert__ts">{a.ts}</div>
        </div>
      ))}
    </div>
  )
}
