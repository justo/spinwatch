import type React from 'react';
import { POWER_STATE_BY_KEY, UNKNOWN_STATE, type TimelinePowerState } from '@spinwatch/shared';
import { isAwake } from './tracks/powerStatePalette';

// Presentational pieces shared by the pool and drive timeline panels.

const stateLabel = (s: TimelinePowerState): string => (POWER_STATE_BY_KEY[s]?.label ?? s).toLowerCase();

// "status <state>" — the muted inline stat shared by the pool header and each
// drill-down disk row (matches the design's DiskStatus/StatePill).
export function StatusStat({ state }: { state: TimelinePowerState }) {
	// Spinning (not just the indeterminate ACTIVE reading) is what earns the warn
	// colour here — a drive that is up is a drive that is not saving power.
	const color =
		state === UNKNOWN_STATE
			? 'var(--fg-3)'
			: isAwake(state)
				? 'var(--warn)'
				: state === 'sleep'
					? '#9AADD0'
					: 'var(--fg-1)';
	return (
		<span style={{ fontSize: 10, color: 'var(--fg-3)', whiteSpace: 'nowrap' }}>
			status <b style={{ color, fontWeight: 600, textTransform: 'lowercase' }}>{stateLabel(state)}</b>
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
