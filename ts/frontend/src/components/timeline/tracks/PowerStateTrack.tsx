import { memo, useMemo } from 'react';
import { UNKNOWN_STATE } from '@spinwatch/shared';
import type { TimelineSegment, TimelineWakeEvent } from '@spinwatch/shared';
import { quantizeBands } from '../lib/bands';
import { useDevicePixelRatio } from '../hooks/useDevicePixelRatio';
import { paletteFor, NODATA_HATCH } from './powerStatePalette';
import { useProcessHover } from '../ProcessHoverContext';
import { useTimelineHover } from '../hooks/useTimelineHover';
import { WakeMarkerLayer } from './WakeMarkerLayer';
import type { TrackRenderProps } from './TrackDefinition';
import type { TimeScale, TimeWindow } from './TrackDefinition';

export interface PowerTrackData {
	segments: TimelineSegment[];
	/** Wake markers overlaid on the bands. Omitted = no dots (a caller with no wakes). */
	wakeEvents?: TimelineWakeEvent[];
}

export const POWER_TRACK_HEIGHT = 26;

// Base geometry layer: pixel-quantized power bands. Memoized on [data, window,
// width] so it never re-renders on hover (design §1.1). The band count is bounded
// by paint width, not data density. `unknown` is the only state painted specially
// — as the no-data hatch — every other key resolves through the palette registry.
function PowerStateTrackImpl({ data, scale, window, now, panelId, trackId, group }: TrackRenderProps<PowerTrackData>) {
	// Rasterize on the DEVICE pixel grid, not the CSS one. Bands are logically
	// contiguous, so no background can show between them — but a boundary that
	// lands mid-device-pixel is antialiased into a blend of its two neighbours,
	// and a blend between a bright `active` band and dark `sleep` reads as a
	// hairline seam, i.e. a hole in the recording. Quantizing to device columns
	// puts every boundary on a whole device pixel, so edges stay crisp at any
	// scale factor. (The drag offset is snapped to the same grid by the group
	// controller, or panning would shift the whole track back off it.)
	const dpr = useDevicePixelRatio();
	const deviceW = Math.max(1, Math.round(scale.width * dpr));
	const bands = useMemo(
		() => quantizeBands(data.segments, window, deviceW, now),
		[data.segments, window, deviceW, now],
	);
	const liveEdge = now >= window.end - 1000;

	return (
		<div
			style={{
				position: 'relative',
				width: scale.width,
				height: '100%',
				background: 'var(--ink-0)',
				border: '1px solid var(--ink-3)',
				borderRadius: 2,
				overflow: 'hidden',
			}}
		>
			{bands.map((b, i) => (
				<div
					key={i}
					data-testid="power-band"
					data-state={b.state}
					style={{
						position: 'absolute',
						left: b.x / dpr,
						// The last band runs to the container's own (fractional) width:
						// rounding to device columns can otherwise leave a sliver of
						// background uncovered at the right edge.
						width: i === bands.length - 1 ? Math.max(b.w / dpr, scale.width - b.x / dpr) : b.w / dpr,
						top: 0,
						bottom: 0,
						background: b.state === UNKNOWN_STATE ? NODATA_HATCH : paletteFor(b.state).fill,
					}}
				/>
			))}

			{/* Discrete dim-on-process-hover spotlight (leaf layer; keeps bands static). */}
			<PowerDimOverlay scale={scale} window={window} now={now} />

			{/* Per-frame crosshair highlight: brightens the single segment under the
          synced cursor (design §2.2 — the sanctioned cheap continuous effect).
          A separate leaf so the memoized bands never re-render on hover. */}
			{group && (
				<PowerCrosshairHighlight
					segments={data.segments}
					scale={scale}
					window={window}
					now={now}
					group={group}
					panelId={panelId}
					trackId={trackId}
				/>
			)}

			{liveEdge && (
				<div
					style={{
						position: 'absolute',
						right: 0,
						top: 0,
						bottom: 0,
						width: 2,
						background: 'var(--accent)',
						boxShadow: '0 0 6px var(--accent)',
						animation: 'dtp-pulse 1.8s ease-in-out infinite',
					}}
				/>
			)}

			{/* Wake markers last, so a dot stays hittable over every band and sublayer. */}
			{data.wakeEvents && data.wakeEvents.length > 0 && (
				<WakeMarkerLayer events={data.wakeEvents} scale={scale} window={window} />
			)}
		</div>
	);
}

// Thin leaf sublayer: when a process bar is hovered, scrim the window OUTSIDE that
// session's time span so the power states it spun are spotlit. Consumes the
// process-hover context alone, so a hover re-renders only this overlay — never the
// memoized bands (design §2.2 perf contract).
function PowerDimOverlay({ scale, window, now }: { scale: TimeScale; window: TimeWindow; now: number }) {
	const { hovered } = useProcessHover();
	if (!hovered) return null;
	const end = hovered.endedAt ?? now;
	if (end <= window.start || hovered.startedAt >= window.end) return null;

	const leftW = scale.xOf(hovered.startedAt);
	const rightX = scale.xOf(end);
	const scrim = (key: string, left: number, width: number) =>
		width > 0.5 ? (
			<div
				key={key}
				data-testid="power-dim"
				style={{
					position: 'absolute',
					left,
					width,
					top: 0,
					bottom: 0,
					background: 'var(--ink-0)',
					opacity: 0.62,
					pointerEvents: 'none',
				}}
			/>
		) : null;

	return (
		<>
			{scrim('dim-l', 0, leftW)}
			{scrim('dim-r', rightX, scale.width - rightX)}
		</>
	);
}

// Thin leaf sublayer: highlights the power segment under the group-synced
// crosshair. Subscribes to hoverTime/hoverOrigin alone (via useTimelineHover), so
// the per-frame work is one segment lookup + one overlay rect — the memoized bands
// stay off this path (design §1.1/§2.2). The highlight shows on every grouped
// panel so the spotlight stays coherent across the group, but is brighter on the
// panel the cursor is physically in (`isCursorInPanel`) and brightest on this very
// track (`isCursorHere`), so secondary panels read as secondary.
function PowerCrosshairHighlight({
	segments,
	scale,
	window,
	now,
	group,
	panelId,
	trackId,
}: {
	segments: TimelineSegment[];
	scale: TimeScale;
	window: TimeWindow;
	now: number;
	group: string;
	panelId: string;
	trackId: string;
}) {
	const { time, isCursorHere, isCursorInPanel } = useTimelineHover(group, panelId, trackId);
	if (time === null || time < window.start || time > window.end) return null;

	const seg = segments.find(s => time >= s.startedAt && time < (s.endedAt ?? now + 1));
	if (!seg) return null;

	const left = scale.xOf(seg.startedAt);
	const right = scale.xOf(seg.endedAt ?? now);
	const w = right - left;
	if (w <= 0.5) return null;

	const opacity = isCursorHere ? 0.16 : isCursorInPanel ? 0.1 : 0.06;

	return (
		<div
			data-testid="power-highlight"
			style={{
				position: 'absolute',
				left,
				width: w,
				top: 0,
				bottom: 0,
				background: 'var(--fg-0, #fff)',
				opacity,
				mixBlendMode: 'overlay',
				pointerEvents: 'none',
			}}
		/>
	);
}

export const PowerStateTrack = memo(PowerStateTrackImpl);
