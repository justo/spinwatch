import type { TrackDefinition } from './TrackDefinition'
import { PowerStateTrack, POWER_TRACK_HEIGHT, type PowerTrackData } from './PowerStateTrack'
import { TimeAxisTrack, TIME_AXIS_HEIGHT } from './TimeAxisTrack'

// Ordered, top-to-bottom track stack. Adding a track = append its definition here
// (plus a TrackConfig toggleKey for toggleable ones); the panel/store/other tracks
// don't change. Phase 1 ships only the two always-visible tracks: power + axis.

const EMPTY_POWER: PowerTrackData = { segments: [], wakeEvents: [] }

const powerTrack: TrackDefinition<PowerTrackData> = {
  id: 'power',
  label: 'POWER',
  alwaysVisible: true,
  height: POWER_TRACK_HEIGHT,
  select: (state, { serial }) => state.history[serial] ?? EMPTY_POWER,
  Component: PowerStateTrack,
}

const axisTrack: TrackDefinition<null> = {
  id: 'axis',
  label: '',
  alwaysVisible: true,
  height: TIME_AXIS_HEIGHT,
  select: () => null,
  Component: TimeAxisTrack,
}

// The element type erases TData — the panel dispatches select→Component per track,
// so the registry holds them uniformly. Each definition stays internally typed.
export const TIMELINE_TRACKS: TrackDefinition[] = [
  powerTrack as unknown as TrackDefinition,
  axisTrack as unknown as TrackDefinition,
]
