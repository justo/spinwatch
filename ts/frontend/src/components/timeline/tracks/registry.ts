import type { TimelineProcessEvent } from '@spinwatch/shared'
import type { TrackDefinition } from './TrackDefinition'
import { PowerStateTrack, POWER_TRACK_HEIGHT, type PowerTrackData } from './PowerStateTrack'
import { ActivitySparklineTrack, SPARKLINE_HEIGHT } from './ActivitySparklineTrack'
import { ProcessActivityTrack, processTrackHeight } from './ProcessActivityTrack'
import { TimeAxisTrack, TIME_AXIS_HEIGHT } from './TimeAxisTrack'

// Ordered, top-to-bottom track stack. Adding a track = append its definition here
// (plus a TrackConfig toggleKey for toggleable ones); the panel/store/other tracks
// don't change. Power + axis are always visible; sparkline + process are toggleable.

const EMPTY_POWER: PowerTrackData = { segments: [], wakeEvents: [] }
// Stable empty reference: a selector returning a fresh `[]` each call makes
// useStore re-render forever (new identity every render). Share one constant.
const EMPTY_ACTIVITY: TimelineProcessEvent[] = []

const powerTrack: TrackDefinition<PowerTrackData> = {
  id: 'power',
  label: 'POWER',
  alwaysVisible: true,
  height: POWER_TRACK_HEIGHT,
  select: (state, { serial }) => state.history[serial] ?? EMPTY_POWER,
  Component: PowerStateTrack,
}

const sparklineTrack: TrackDefinition<TimelineProcessEvent[]> = {
  id: 'sparkline',
  label: 'ACTIVITY',
  toggleKey: 'showSparkline',
  height: SPARKLINE_HEIGHT,
  select: (state, { pool }) => state.activityByPool[pool] ?? EMPTY_ACTIVITY,
  Component: ActivitySparklineTrack,
}

const processTrack: TrackDefinition<TimelineProcessEvent[]> = {
  id: 'process',
  label: 'PROCESS',
  toggleKey: 'showProcessEvents',
  height: processTrackHeight,
  select: (state, { pool }) => state.activityByPool[pool] ?? EMPTY_ACTIVITY,
  Component: ProcessActivityTrack,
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
  sparklineTrack as unknown as TrackDefinition,
  processTrack as unknown as TrackDefinition,
  axisTrack as unknown as TrackDefinition,
]
