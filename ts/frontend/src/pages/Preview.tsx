// Dev-only component gallery for the design → code screenshot loop. Renders each
// registry entry tagged with `data-shot` so scripts/design/screenshots.ts can capture
// it in isolation. Registered as a lazy, DEV-guarded route in App.tsx, so it is
// excluded from production builds. Not linked in the nav — reach it at /preview.
import { registry } from '../preview/registry'

export default function Preview() {
  return (
    <div style={{ padding: 24, background: 'var(--ink-0)', minHeight: '100vh' }}>
      <div className="eyebrow" style={{ marginBottom: 16 }}>
        component preview · {registry.length} cards
      </div>
      {registry.map((e) => (
        <section key={e.key} style={{ marginBottom: 32 }}>
          <div className="eyebrow" style={{ marginBottom: 8, color: 'var(--fg-3)' }}>
            {e.label} · {e.key}
          </div>
          <div
            data-shot={e.key}
            style={{ display: 'inline-block', padding: 16, background: 'var(--ink-0)' }}
          >
            {e.node}
          </div>
        </section>
      ))}
    </div>
  )
}
