import { useEffect } from 'react'
import { BrowserRouter, Routes, Route } from 'react-router-dom'
import { Tooltip } from 'react-tooltip'
import { TimeFormatProvider } from './hooks/useTimeFormat'
import { useSseConnection } from './hooks/useSseConnection'
import { useStore } from './store'
import 'react-tooltip/dist/react-tooltip.css'
import { Sidebar } from './components/Sidebar'
import { TopBar } from './components/ui/TopBar'
import Dashboard from './pages/Dashboard'
import Events    from './pages/Events'
import Drives    from './pages/Drives'
import Timeline  from './pages/Timeline'
import Settings      from './pages/Settings'
import ProbeSettings from './pages/ProbeSettings'
import Debug         from './pages/Debug'
import Logs          from './pages/Logs'

export default function App() {
  useSseConnection()
  useEffect(() => {
    useStore.getState().loadDrives().catch(() => {
      useStore.getState().setConnectionError('Failed to load drives')
    })
  }, [])

  return (
    <TimeFormatProvider>
    <BrowserRouter>
      <div className="sw-app">
        <Sidebar />
        <div className="sw-main">
          <TopBar />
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
    </TimeFormatProvider>
  )
}
