import { BrowserRouter, Routes, Route } from 'react-router-dom'
import { Tooltip } from 'react-tooltip'
import 'react-tooltip/dist/react-tooltip.css'
import { Sidebar } from './components/Sidebar'
import Dashboard from './pages/Dashboard'
import Events    from './pages/Events'
import Drives    from './pages/Drives'
import Timeline  from './pages/Timeline'
import Settings  from './pages/Settings'

export default function App() {
  return (
    <BrowserRouter>
      <div className="app-shell">
        <Sidebar />
        <div className="main-content">
          <Routes>
            <Route path="/"         element={<Dashboard />} />
            <Route path="/events"   element={<Events />}    />
            <Route path="/drives"   element={<Drives />}    />
            <Route path="/timeline" element={<Timeline />}  />
            <Route path="/settings" element={<Settings />}  />
          </Routes>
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
