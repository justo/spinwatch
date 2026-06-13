import { useEffect, useState, lazy, Suspense } from 'react'
import { BrowserRouter, Routes, Route } from 'react-router-dom'
import { Tooltip } from 'react-tooltip'
import { TimeFormatProvider } from './hooks/useTimeFormat'
import { AuthProvider, useAuth } from './hooks/useAuth'
import { useSseConnection } from './hooks/useSseConnection'
import { useStore } from './store'
import 'react-tooltip/dist/react-tooltip.css'
import { Sidebar } from './components/Sidebar'
import { TopBar } from './components/ui/TopBar'
import Login      from './pages/Login'
import Dashboard from './pages/Dashboard'
import Events    from './pages/Events'
import Drives    from './pages/Drives'
import Timeline  from './pages/Timeline'
import Settings      from './pages/Settings'
import ProbeSettings from './pages/ProbeSettings'
import Debug         from './pages/Debug'
import Logs          from './pages/Logs'

// Dev-only component gallery for the design → code screenshot loop. Lazy +
// DEV-guarded so it is excluded from production builds.
const Preview = import.meta.env.DEV ? lazy(() => import('./pages/Preview')) : null

// The signed-in application: live data wiring + router shell. Mounted only once
// auth has cleared, so the SSE stream and initial loads carry the session.
function AuthenticatedApp() {
  useSseConnection()
  const [navOpen, setNavOpen] = useState(false)
  useEffect(() => {
    useStore.getState().loadDrives().catch(() => {
      useStore.getState().setConnectionError('Failed to load drives')
    })
  }, [])

  return (
    <BrowserRouter>
      <div className="sw-app">
        <Sidebar open={navOpen} onNavigate={() => setNavOpen(false)} />
        <div className="sw-scrim" onClick={() => setNavOpen(false)} hidden={!navOpen} />
        <div className="sw-main">
          <TopBar onMenuToggle={() => setNavOpen(v => !v)} />
          <div className="sw-content">
            <Routes>
              <Route path="/"           element={<Dashboard />} />
              <Route path="/drives"     element={<Drives />}    />
              <Route path="/timeline"   element={<Timeline />}  />
              <Route path="/settings"   element={<Settings />}  />
              <Route path="/probe/logs"      element={<Logs />}          />
              <Route path="/probe/settings" element={<ProbeSettings />} />
              {/* Unlisted routes — reachable by URL, not in nav */}
              <Route path="/events"     element={<Events />}    />
              <Route path="/debug"      element={<Debug />}     />
              {Preview && (
                <Route path="/preview" element={<Suspense fallback={null}><Preview /></Suspense>} />
              )}
            </Routes>
          </div>
        </div>
      </div>
      <Tooltip
        id="sw-timeline-tip"
        float
        style={{ fontSize: '12px', padding: '4px 8px', zIndex: 9999 }}
      />
    </BrowserRouter>
  )
}

// Decides between the login screen and the app. Renders nothing until the
// initial auth-status check resolves, to avoid a flash of either view.
function AuthGate() {
  const { status } = useAuth()
  if (status === null) return null
  if (status.enabled && !status.authenticated) return <Login />
  return <AuthenticatedApp />
}

export default function App() {
  return (
    <AuthProvider>
      <TimeFormatProvider>
        <AuthGate />
      </TimeFormatProvider>
    </AuthProvider>
  )
}
