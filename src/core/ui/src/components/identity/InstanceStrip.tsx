import { useResizeWidth } from '../timeline/hooks/useResizeWidth';
import { fmtDateTime, fmtDur } from '../timeline/lib/format';

// Both instance shapes carry these, and nothing else is drawn, so the strip
// takes the intersection rather than one of them.
type StripInstance = { id: number; startedAt: number; endedAt: number | null; wokeDisk: boolean };

// Every instance of one process on one axis: where the work fell, which the
// totals cannot say. Not the timeline component — that packs lanes and pans a
// shared window, neither of which applies here.

// Below this an instance is invisible and unhoverable, so short ones are drawn
// at a floor rather than accurately. The strip is for distribution, not duration.
const MIN_MARK_PX = 2;
const HEIGHT = 34;

export function InstanceStrip({ instances, hour12 }: { instances: StripInstance[]; hour12: boolean }) {
	const [ref, width] = useResizeWidth<HTMLDivElement>(720);

	if (instances.length === 0) return null;

	const nowMs = Date.now();
	const startsMs = instances.map(i => i.startedAt * 1000);
	const endsMs = instances.map(i => (i.endedAt === null ? nowMs : i.endedAt * 1000));
	const from = Math.min(...startsMs);
	// An open instance runs to now, so the axis has to reach it or its mark falls
	// off the right edge.
	const to = Math.max(...endsMs, nowMs);
	const span = Math.max(1, to - from);
	const x = (t: number) => ((t - from) / span) * width;

	return (
		<div className="sw-strip" ref={ref} data-testid="instance-strip">
			<svg width={width} height={HEIGHT} role="img" aria-label={`${instances.length} instances over time`}>
				<line x1={0} y1={HEIGHT / 2} x2={width} y2={HEIGHT / 2} className="sw-strip-axis" />
				{instances.map((inst, n) => {
					const left = x(startsMs[n]!);
					const w = Math.max(MIN_MARK_PX, x(endsMs[n]!) - left);
					return (
						<rect
							key={inst.id}
							x={Math.min(left, Math.max(0, width - w))}
							y={HEIGHT / 2 - 7}
							width={w}
							height={14}
							rx={2}
							className={inst.wokeDisk ? 'sw-strip-mark sw-strip-mark--woke' : 'sw-strip-mark'}
						>
							<title>
								{`${fmtDateTime(startsMs[n]!, hour12)} · ${fmtDur(endsMs[n]! - startsMs[n]!)}${
									inst.wokeDisk ? ' · woke the pool' : ''
								}`}
							</title>
						</rect>
					);
				})}
			</svg>
			<div className="sw-strip-bounds">
				<span>{fmtDateTime(from, hour12)}</span>
				<span>{fmtDateTime(to, hour12)}</span>
			</div>
		</div>
	);
}
