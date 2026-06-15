import type { StateCreator } from 'zustand'
import { api, type ActivitySession } from '../api'
import { WINDOW_SECONDS } from '../lib/powerStates'

export type SparklinePoint = never

// A process-activity span for the timeline's ProcessActivityTrack (#13/#84): one
// continuous run of IO from an identity over a pool, sourced from io_sessions.
export type ProcessEvent = {
  id: number
  pool: string
  process: string
  containerName: string
  startedAt: number
  endedAt: number
  activeSeconds: number
  open: boolean
}

function toProcessEvent(s: ActivitySession): ProcessEvent {
  return {
    id:            s.id,
    pool:          s.pool,
    process:       s.process_name,
    containerName: s.container_name,
    startedAt:     s.started_at,
    endedAt:       s.ended_at,
    activeSeconds: s.active_seconds,
    open:          s.open === 1,
  }
}

export type TrackConfig = {
  showSparkline: boolean
  showProcessEvents: boolean
}

const defaultTrackConfig: TrackConfig = {
  showSparkline: true,
  showProcessEvents: true,
}

function loadTracksFromStorage(): TrackConfig {
  try {
    const raw = localStorage.getItem('spinwatch:tracks')
    if (raw) return { ...defaultTrackConfig, ...JSON.parse(raw) }
  } catch {}
  return defaultTrackConfig
}

export type TimelineSlice = {
  tracks: TrackConfig
  sparklinePoints: SparklinePoint[]
  processEvents: ProcessEvent[]
  setTrackConfig: (config: Partial<TrackConfig>) => void
  loadHistory: () => Promise<void>
}

export const createTimelineSlice: StateCreator<TimelineSlice, [], [], TimelineSlice> = (set) => ({
  tracks: loadTracksFromStorage(),
  sparklinePoints: [],
  processEvents: [],
  setTrackConfig: (config) => {
    set((state) => {
      const merged: TrackConfig = { ...state.tracks, ...config }
      localStorage.setItem('spinwatch:tracks', JSON.stringify(merged))
      return { tracks: merged }
    })
  },
  loadHistory: async () => {
    const now = Math.floor(Date.now() / 1000)
    try {
      const sessions = await api.getActivity({ from: now - WINDOW_SECONDS, to: now })
      set({ processEvents: sessions.map(toProcessEvent) })
    } catch {
      // Feature off, or API unreachable — leave the track empty rather than error.
    }
  },
})
