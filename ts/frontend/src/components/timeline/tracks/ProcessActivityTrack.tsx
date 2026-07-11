import { useMemo, useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import type { TimelineProcessEvent } from '@spinwatch/shared';
import { packLanes } from '../lib/lanes';
import { fmtClock, fmtDur } from '../lib/format';
import { useTimelineInteractions } from '../hooks/useTimelineInteractions';
import { useProcessHover } from '../ProcessHoverContext';
import { useTimeFormat } from '../../../hooks/useTimeFormat';
import type { TrackRenderProps } from './TrackDefinition';

export const PROCESS_LANE_H = 13;
export const PROCESS_LANE_GAP = 2;

// A small CSS-drawn corrugated-box glyph standing in for a container runtime,
// ported from the design's ProcTooltip (avoids a trademarked runtime logo).
function ContainerIcon() {
	return (
		<span
			aria-hidden
			style={{
				display: 'inline-block',
				width: 11,
				height: 8,
				flexShrink: 0,
				border: '1px solid var(--accent)',
				borderRadius: 1.5,
				background:
					'repeating-linear-gradient(90deg, transparent 0, transparent 2px, var(--accent) 2px, var(--accent) 2.6px)',
				opacity: 0.85,
			}}
		/>
	);
}

// Height grows with lane count so overlapping sessions never collide. The registry
// calls this without `now`, so open sessions are measured to wall-clock now — lane
// count is stable enough between this and the render's `now` that the difference is
// invisible (and overflow is clipped either way).
export function processTrackHeight(data: TimelineProcessEvent[]): number {
	const { laneCount } = packLanes(data, Date.now());
	return laneCount * PROCESS_LANE_H + (laneCount - 1) * PROCESS_LANE_GAP;
}

interface Tip {
	ev: TimelineProcessEvent;
	left: number;
	top: number;
}

// Windowed process-activity track: lane-packed IO sessions as bars. Each bar owns
// its hover (a bar-anchored tooltip + publishes to the panel's process-hover channel
// so the power track can spotlight it) and click (→ app-level emit). Panel gestures
// live on the container, so a press on empty track space still pans (design §2.3).
// The tooltip is portalled to <body> so the track row's pan-clip can't eat it.
export function ProcessActivityTrack({ data, scale, now, panelId, trackId }: TrackRenderProps<TimelineProcessEvent[]>) {
	const { placed } = useMemo(() => packLanes(data, now), [data, now]);
	const { emit } = useTimelineInteractions();
	const { setHovered } = useProcessHover();
	const { hour12 } = useTimeFormat();
	const [tip, setTip] = useState<Tip | null>(null);

	const onEnter = (ev: TimelineProcessEvent) => (e: MouseEvent) => {
		const r = e.currentTarget.getBoundingClientRect();
		setHovered(ev);
		setTip({ ev, left: r.left, top: r.bottom + 4 });
	};
	const onLeave = () => {
		setHovered(null);
		setTip(null);
	};

	return (
		<div style={{ position: 'relative', width: scale.width, height: '100%' }}>
			{placed.map(({ item, lane }) => {
				const x = scale.xOf(item.startedAt);
				const end = item.endedAt ?? now;
				const rawW = scale.xOf(end) - x;
				// Sessions too short to draw as a bar render as a round dot of
				// diameter PROCESS_LANE_H, centered on the timestamp so it stays
				// hoverable. Real bars keep their extent with fully-rounded ends.
				const w = Math.max(PROCESS_LANE_H, rawW);
				const left = rawW < PROCESS_LANE_H ? x - (PROCESS_LANE_H - rawW) / 2 : x;
				return (
					<div
						key={item.id}
						data-testid="process-bar"
						data-process={item.process}
						onMouseEnter={onEnter(item)}
						onMouseLeave={onLeave}
						onClick={() => emit({ trackId, panelId, datum: item, kind: 'click' })}
						style={{
							position: 'absolute',
							left,
							width: w,
							top: lane * (PROCESS_LANE_H + PROCESS_LANE_GAP),
							height: PROCESS_LANE_H,
							background: item.open ? 'var(--accent)' : 'var(--accent-dim)',
							borderRadius: PROCESS_LANE_H / 2,
							cursor: 'pointer',
						}}
					/>
				);
			})}

			{tip &&
				createPortal(
					<div
						data-testid="process-tooltip"
						role="tooltip"
						style={{
							position: 'fixed',
							left: tip.left,
							top: tip.top,
							zIndex: 50,
							minWidth: 168,
							maxWidth: 300,
							pointerEvents: 'none',
							background: 'var(--ink-1)',
							border: '1px solid var(--accent)',
							borderRadius: 'var(--r-sm, 3px)',
							padding: '7px 9px',
							fontFamily: 'var(--font-mono)',
							fontSize: 10,
							color: 'var(--fg-1)',
							boxShadow: '0 6px 20px rgba(0,0,0,0.55)',
							display: 'flex',
							flexDirection: 'column',
							gap: 5,
							whiteSpace: 'nowrap',
						}}
					>
						<div style={{ color: 'var(--accent)', fontWeight: 600 }}>{tip.ev.process}</div>

						{tip.ev.containerName && (
							<div style={{ display: 'flex', alignItems: 'center', gap: 5, color: 'var(--fg-2)' }}>
								<ContainerIcon />
								<span>{tip.ev.containerName}</span>
							</div>
						)}

						{tip.ev.dataset && (
							<div style={{ display: 'flex', alignItems: 'center', gap: 5, color: 'var(--fg-3)' }}>
								dataset
								<span style={{ color: 'var(--fg-1)' }}>{tip.ev.dataset}</span>
							</div>
						)}

						<div style={{ display: 'flex', gap: 8, color: 'var(--fg-2)' }}>
							<span>{fmtClock(tip.ev.startedAt, hour12)}</span>
							<span style={{ color: 'var(--ink-4)' }}>→</span>
							<span>{tip.ev.open ? 'now' : fmtClock(tip.ev.endedAt ?? now, hour12)}</span>
							<span style={{ color: 'var(--fg-3)' }}>· {fmtDur((tip.ev.endedAt ?? now) - tip.ev.startedAt)}</span>
						</div>

						<div style={{ color: 'var(--fg-3)' }}>
							r{tip.ev.readCount} · w{tip.ev.writeCount}
							{tip.ev.open ? ' · live' : ''}
						</div>
					</div>,
					document.body,
				)}
		</div>
	);
}
