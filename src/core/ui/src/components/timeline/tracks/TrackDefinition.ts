// The pluggable track contract. A track is "given my data + a time→pixel scale,
// paint myself," plus its own element hover/click — never scroll/zoom/pan, which
// the panel owns, so a track can't break group sync. Adding a track = implement
// this shape and append to tracks/registry.ts; nothing else changes.
import type { FC } from 'react';
import type { RootState } from '../../../store';
import type { TrackConfig } from '../../../store/timelineSlice';
import type { VdevSeverity } from '@spinwatch/shared';
import type { TimeScale, TimeWindow } from '../lib/timeWindow';

export type { TimeScale, TimeWindow };

// Context a track's selector uses to pull its slice from the store.
export interface TrackSelectCtx {
	serial: string;
	pool: string;
}

// Props the panel hands a track's base (geometry) component. Deliberately omits
// hoverTime — it changes every frame and would defeat the static/dynamic split
// (design §1.1/§2.1); hover-reactive bits live in a separate leaf sublayer.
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

export interface TrackDefinition<TData = unknown> {
	id: string; // 'power' | 'process' | 'sparkline' | 'axis'
	label: string;
	alwaysVisible?: boolean; // power + axis can't be toggled off
	toggleKey?: keyof TrackConfig; // gate for toggleable tracks
	height: number | ((data: TData) => number);
	select(state: RootState, ctx: TrackSelectCtx): TData;
	Component: FC<TrackRenderProps<TData>>;
}
