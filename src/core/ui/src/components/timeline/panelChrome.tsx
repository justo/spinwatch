import type React from 'react';
import { POWER_STATE_BY_KEY, type TimelinePowerState } from '@spinwatch/shared';
import { isAsleep, isUnevidenced } from './tracks/powerStatePalette';

// Presentational pieces shared by the pool and drive timeline panels.

const stateLabel = (s: TimelinePowerState): string => (POWER_STATE_BY_KEY[s]?.label ?? s).toLowerCase();

type GlyphKind = 'awake' | 'lowpower' | 'asleep' | 'nodata';

// idle_c is the one spun-up level that is not full speed — the design's "low power".
const glyphKind = (s: TimelinePowerState): GlyphKind =>
	isUnevidenced(s) || !POWER_STATE_BY_KEY[s]
		? 'nodata'
		: isAsleep(s)
			? 'asleep'
			: s === 'idle_c'
				? 'lowpower'
				: 'awake';

const GLYPH: Record<Exclude<GlyphKind, 'nodata'>, string> = { awake: '●', lowpower: '◑', asleep: '○' };

// "status" lead-in kept from the app; glyph + colour are the design system's state label.
export function StatusStat({ state }: { state: TimelinePowerState }) {
	const kind = glyphKind(state);
	return (
		<span className="sw-status-stat" data-state={kind}>
			status
			<span className="sw-state">
				{kind === 'nodata' ? (
					<span className="sw-state__ring" aria-hidden />
				) : (
					<span className="sw-state__mark" aria-hidden>
						{GLYPH[kind]}
					</span>
				)}
				{stateLabel(state)}
			</span>
		</span>
	);
}

export function PoolCaret({ open }: { open: boolean }) {
	return (
		<svg
			width="12"
			height="12"
			viewBox="0 0 12 12"
			style={{
				transform: open ? 'rotate(90deg)' : 'none',
				transition: 'transform 150ms ease',
				flexShrink: 0,
				color: 'var(--fg-3)',
			}}
		>
			<path
				d="M4 2.5L8 6L4 9.5"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.5"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

// One track cell: paints at the shared scale inside a fixed-height, clipped band
// that reads `--dtp-pan` so a drag slides every track with one compositor
// transform. `data-track-id` lets the panel resolve cursor-Y → track for hover.
export function TrackRow({
	id,
	height,
	offsetPx,
	children,
}: {
	id: string;
	height: number;
	offsetPx: number;
	children: React.ReactNode;
}) {
	return (
		<div data-track-id={id} style={{ height, overflow: 'hidden', position: 'relative' }}>
			<div
				style={{
					height,
					// Shifted left by the overscan margin so a drag slides pre-rendered
					// content in rather than exposing blank track at the trailing edge.
					transform: `translateX(calc(var(--dtp-pan, 0px) - ${offsetPx}px))`,
					willChange: 'transform',
				}}
			>
				{children}
			</div>
		</div>
	);
}
