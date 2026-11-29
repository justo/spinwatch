import { Link } from 'react-router';
import type { ChangeMarker } from '@spinwatch/shared';
import { makeScale, type TimeWindow } from './lib/timeWindow';
import { sourceLabel } from '../changes/format';

const COLOR = 'var(--info)';
// Markers this close in pixels share one line, so one tick's worth of per-drive changes reads as one.
const MERGE_PX = 6;
// Room above the first track for the flags, so a label never covers a process dot.
export const FLAG_LANE_PX = 16;

type Line = { x: number; markers: ChangeMarker[] };

export function groupLines(markers: ChangeMarker[], window: TimeWindow, width: number): Line[] {
	const scale = makeScale(window, width);
	const lines: Line[] = [];
	for (const m of [...markers].sort((a, b) => a.at - b.at)) {
		const ms = m.at * 1000;
		if (ms < window.start || ms > window.end) continue;
		const x = scale.xOf(ms);
		const last = lines[lines.length - 1];
		if (last && x - last.x <= MERGE_PX) last.markers.push(m);
		else lines.push({ x, markers: [m] });
	}
	return lines;
}

// A dashed line per change marker across the stack, with a flag at the top that
// opens its before/after (#428). Lives in the pan layer beside the now-marker.
export function ChangeMarkerLines({
	markers,
	window,
	width,
}: {
	markers: ChangeMarker[];
	window: TimeWindow;
	width: number;
}) {
	return (
		<>
			{groupLines(markers, window, width).map(line => {
				const first = line.markers[0]!;
				const title = line.markers.map(m => `${m.label} (${sourceLabel(m)})`).join('\n');
				return (
					<div
						key={first.id}
						data-testid="change-marker"
						data-marker-id={first.id}
						className="sw-cmk-line"
						style={{
							position: 'absolute',
							top: 0,
							bottom: 0,
							left: line.x,
							width: 0,
							borderLeft: `1px dashed ${COLOR}`,
							pointerEvents: 'none',
						}}
					>
						<Link
							to={`/markers/${first.id}`}
							className="sw-cmk-flag"
							title={title}
							aria-label={`Before and after: ${first.label}`}
							style={{ pointerEvents: 'auto' }}
						>
							{line.markers.length > 1 ? `${line.markers.length} changes` : first.label}
						</Link>
					</div>
				);
			})}
		</>
	);
}
