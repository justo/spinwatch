import { memo, useMemo } from 'react';
import { platterLayout, type PlatterIoData } from '../lib/platterIo';
import { NODATA_HATCH } from './powerStatePalette';
import { bytes } from '../../../lib/bytes';
import type { TrackRenderProps } from './TrackDefinition';
import { FutureGrid } from './FutureGrid';

// Passthrough commands (power checks, SMART, temperature) never reach /proc/diskstats (#407).
const MEASURED_TITLE =
	'No data read or written. Commands that move no data, such as power checks or temperature reads, do not show here.';

export const PLATTER_TRACK_HEIGHT = 12;

// /proc/diskstats, nothing attributed (#402): bars are completed I/O, a flat fill a
// measured idle stretch, the hatch unsampled, and the pending tail left blank.
function PlatterIoTrackImpl({ data, scale, window, now }: TrackRenderProps<PlatterIoData>) {
	const { runs, bars, native } = useMemo(
		() => platterLayout(data, window, scale.width, now),
		[data, window, scale.width, now],
	);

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
					title={r.measured ? MEASURED_TITLE : 'Platter I/O not sampled'}
					style={{
						position: 'absolute',
						left: r.x,
						width: r.w,
						top: 0,
						bottom: 0,
						background: r.measured ? 'var(--ink-2)' : NODATA_HATCH,
						boxShadow: r.measured ? 'inset 0 -1px 0 var(--ink-4)' : undefined,
						borderRight: native ? '1px solid var(--ink-0)' : undefined,
					}}
				/>
			))}
			{bars.map((b, i) => (
				<div
					key={`b${i}`}
					data-testid="platter-bar"
					title={`Platter: ${b.reads} reads · ${b.writes} writes · ${bytes(b.bytes)}`}
					style={{
						position: 'absolute',
						left: b.x,
						width: Math.max(0.6, b.w - (native ? 1 : 0.5)),
						bottom: 0,
						height: `${b.h * 100}%`,
						background: `linear-gradient(to top, var(--info) ${b.writeShare * 100}%, var(--accent-dim) ${b.writeShare * 100}%)`,
					}}
				/>
			))}
			<FutureGrid window={window} width={scale.width} now={now} />
		</div>
	);
}

export const PlatterIoTrack = memo(PlatterIoTrackImpl);
