import type { TimelineBar } from '@spinwatch/shared';
import { EMPTY_SERIES } from '../lib/stateSeries';
import type { TrackDefinition } from './TrackDefinition';
import { PowerStateTrack, POWER_TRACK_HEIGHT, type PowerTrackData } from './PowerStateTrack';
import { ActivitySparklineTrack, SPARKLINE_HEIGHT } from './ActivitySparklineTrack';
import { ProcessActivityTrack, processTrackHeight } from './ProcessActivityTrack';
import { TimeAxisTrack, TIME_AXIS_HEIGHT } from './TimeAxisTrack';
import { PlatterIoTrack, PLATTER_TRACK_HEIGHT } from './PlatterIoTrack';
import { EMPTY_PLATTER_IO, type PlatterIoData } from '../lib/platterIo';

// Ordered, top-to-bottom track stack. Adding a track = append its definition here
// (plus a TrackConfig toggleKey for toggleable ones); the panel/store/other tracks
// don't change. Power + axis are always visible; the rest are toggleable.

// Stable empty reference: a selector returning a fresh `[]` each call makes
// useStore re-render forever (new identity every render). Share one constant.
const EMPTY_ACTIVITY: TimelineBar[] = [];

const powerTrack: TrackDefinition<PowerTrackData> = {
	id: 'power',
	label: 'POWER',
	alwaysVisible: true,
	height: POWER_TRACK_HEIGHT,
	select: (state, { serial }) => state.stateSeries[serial] ?? EMPTY_SERIES,
	Component: PowerStateTrack,
};

const sparklineTrack: TrackDefinition<TimelineBar[]> = {
	id: 'sparkline',
	label: 'ACTIVITY',
	toggleKey: 'showSparkline',
	height: SPARKLINE_HEIGHT,
	select: (state, { pool }) => state.activityByPool[pool] ?? EMPTY_ACTIVITY,
	Component: ActivitySparklineTrack,
};

const processTrack: TrackDefinition<TimelineBar[]> = {
	id: 'process',
	label: 'PROCESS',
	toggleKey: 'showProcessEvents',
	height: processTrackHeight,
	select: (state, { pool }) => state.activityByPool[pool] ?? EMPTY_ACTIVITY,
	Component: ProcessActivityTrack,
};

const platterTrack: TrackDefinition<PlatterIoData> = {
	id: 'platter',
	label: 'PLATTER',
	toggleKey: 'showPlatterIo',
	height: PLATTER_TRACK_HEIGHT,
	select: (state, { serial }) => state.platterIoByDrive[serial] ?? EMPTY_PLATTER_IO,
	Component: PlatterIoTrack,
};

const axisTrack: TrackDefinition<null> = {
	id: 'axis',
	label: '',
	alwaysVisible: true,
	height: TIME_AXIS_HEIGHT,
	select: () => null,
	Component: TimeAxisTrack,
};

// The element type erases TData — the panel dispatches select→Component per track,
// so the registry holds them uniformly. Each definition stays internally typed.
export const TIMELINE_TRACKS: TrackDefinition[] = [
	powerTrack as unknown as TrackDefinition,
	platterTrack as unknown as TrackDefinition,
	sparklineTrack as unknown as TrackDefinition,
	processTrack as unknown as TrackDefinition,
	axisTrack as unknown as TrackDefinition,
];
