import { memo, useMemo } from 'react';
import { platterLayout, type PlatterIoData } from '../lib/platterIo';
import { NODATA_HATCH } from './powerStatePalette';
import type { TrackRenderProps } from './TrackDefinition';

export const PLATTER_TRACK_HEIGHT = 12;

const fmtBytes = (n: number): string => {
	if (n < 1024) return `${n} B`;
	const units = ['KB', 'MB', 'GB', 'TB'];
	let v = n / 1024;
	let i = 0;
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024;
		i++;
	}
	return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
};

// What the platter itself did (#402), from /proc/diskstats: no fanotify event or
// attribution behind it. Three readings, kept visually apart — a measured stretch
// with no bars is a provably idle disk, bars are completed I/O (writes below
// reads), and the no-data hatch is a stretch nothing measured.
function PlatterIoTrackImpl({ data, scale, window, now }: TrackRenderProps<PlatterIoData>) {
	const { runs, bars } = useMemo(() => platterLayout(data, window, scale.width, now), [data, window, scale.width, now]);

	return (
		<div
			data-testid="platter-track"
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
			{runs.map((r, i) => (
				<div
					key={`r${i}`}
					data-testid="platter-run"
					data-measured={r.measured ? '1' : '0'}
					title={r.measured ? 'Platter measured' : 'Platter I/O not sampled'}
					style={{
						position: 'absolute',
						left: r.x,
						width: r.w,
						top: 0,
						bottom: 0,
						background: r.measured ? 'var(--ink-2)' : NODATA_HATCH,
						boxShadow: r.measured ? 'inset 0 -1px 0 var(--ink-4)' : undefined,
					}}
				/>
			))}
			{bars.map((b, i) => (
				<div
					key={`b${i}`}
					data-testid="platter-bar"
					title={`Platter: ${b.reads} reads · ${b.writes} writes · ${fmtBytes(b.bytes)}`}
					style={{
						position: 'absolute',
						left: b.x,
						width: Math.max(0.6, b.w - 0.5),
						bottom: 0,
						height: `${b.h * 100}%`,
						background: `linear-gradient(to top, var(--info) ${b.writeShare * 100}%, var(--accent-dim) ${b.writeShare * 100}%)`,
					}}
				/>
			))}
		</div>
	);
}

export const PlatterIoTrack = memo(PlatterIoTrackImpl);
