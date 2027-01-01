import type { VdevSeverity } from '@spinwatch/shared';
import type { TimeScale, TimeWindow } from '../lib/timeWindow';

export type { TimeScale, TimeWindow };

// Props the panel hands a track's base (geometry) component. Deliberately omits
// hoverTime — it changes every frame and would defeat the static/dynamic split;
// hover-reactive bits live in a separate leaf sublayer.
export interface TrackRenderProps<TData = unknown> {
	data: TData;
	scale: TimeScale;
	window: TimeWindow;
	now: number; // epoch ms
	panelId: string; // = drive serial; identifies this panel instance
	trackId: string;
	// Group key for hover/sync awareness. Optional so a track renders standalone
	// (tests); the panel always supplies it. A hover-reactive leaf needs it to call
	// useTimelineHover(group, panelId, trackId) — never the memoized base layer.
	group?: string;
	// How this drive's ZFS vdev state grades (#209). Passed as a render prop
	// rather than folded into `data` because track data comes from memoized
	// store selectors: merging severity in there would mint a new object on
	// every call and re-render forever. Optional — absent means `normal`.
	severity?: VdevSeverity;
}
