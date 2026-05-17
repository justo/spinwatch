import type { StateCreator } from 'zustand'

export type SparklinePoint = never
export type ProcessEvent = never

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
  loadHistory: async () => {},
})
