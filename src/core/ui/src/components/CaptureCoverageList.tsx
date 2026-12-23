import type {
	CaptureCoverage,
	CaptureCoverageStream,
	CaptureStatus,
	PoolCaptureCoverage,
	StreamCoverage,
} from '@spinwatch/shared';
import { isUnsupportedHook } from './captureHooks';
import { Badge } from './ui/Badge';
import { fmtDur } from './timeline/lib/format';

type Tone = 'ok' | 'warn' | 'alert' | 'neutral';
type StreamState = { label: string; tone: Tone; expected: boolean };

const STREAM_NAMES: Record<CaptureCoverageStream, string> = {
	activity: 'Activity',
	reads: 'Reads',
	writers: 'Writers',
};
const STREAMS = Object.keys(STREAM_NAMES) as CaptureCoverageStream[];
const ROW: Record<Tone, string> = { ok: 'ok', warn: 'warn', alert: 'critical', neutral: 'neutral' };

const WRITERS_OFF: Partial<Record<NonNullable<CaptureStatus['writer_tracing']>, string>> = {
	off: 'Off',
	unsupported: 'Unsupported',
	failed: 'Failed',
};

export const UNAVAILABLE_NOTE =
	"Wake causes and process activity aren't recorded; power states still are. If this doesn't clear, fix the cause and restart SpinWatch.";

export function captureSummary(status: CaptureStatus | null, osVersion?: string | null): { tone: Tone; label: string } {
	if (!status) return { tone: 'neutral', label: 'Not reported' };
	if (status.state === 'starting') return { tone: 'neutral', label: 'Starting' };
	if (status.state !== 'active') return { tone: 'alert', label: 'Unavailable' };
	if (
		status.verdict === 'partial' &&
		(status.missing_hooks.length === 0 || status.missing_hooks.some(hook => !isUnsupportedHook(hook, osVersion)))
	) {
		return { tone: 'warn', label: 'eBPF · limited hooks' };
	}
	return { tone: 'ok', label: 'eBPF' };
}

function streamState(
	stream: CaptureCoverageStream,
	coverage: StreamCoverage,
	status: CaptureStatus | null,
): StreamState {
	if (!status) return { label: 'Unknown', tone: 'neutral', expected: false };
	if (status.state === 'starting') return { label: 'Starting', tone: 'neutral', expected: false };
	if (status.state !== 'active') return { label: 'Not captured', tone: 'neutral', expected: false };
	if (stream === 'writers') {
		const off = status?.writer_tracing ? WRITERS_OFF[status.writer_tracing] : 'Unknown';
		if (off) return { label: off, tone: 'neutral', expected: false };
	}
	if (coverage.starting) return { label: 'Starting', tone: 'neutral', expected: true };
	if (coverage.covered) return { label: 'Covered', tone: 'ok', expected: true };
	return { label: 'Not covered', tone: 'alert', expected: true };
}

export function poolCaptureState(pool: PoolCaptureCoverage, status: CaptureStatus | null) {
	const streams = STREAMS.map(stream => ({
		stream,
		coverage: pool.streams[stream],
		state: streamState(stream, pool.streams[stream], status),
	}));
	const gaps = streams.filter(s => s.coverage.gap_seconds > 0);
	const expected = streams.filter(s => s.state.expected);
	const missing = expected.filter(s => !s.coverage.covered && !s.coverage.starting).length;
	let badge: { tone: Tone; label: string };
	if (!status) badge = { tone: 'neutral', label: 'Unknown' };
	else if (status.state !== 'active') badge = captureSummary(status);
	else if (expected.length > 0 && missing === expected.length) badge = { tone: 'alert', label: 'Not covered' };
	else if (missing > 0) badge = { tone: 'warn', label: 'Partly covered' };
	else if (gaps.length > 0) badge = { tone: 'warn', label: 'Recent gaps' };
	else if (streams.some(({ state }) => state.label === 'Starting')) badge = { tone: 'neutral', label: 'Starting' };
	else badge = { tone: 'ok', label: 'Covered' };
	return { streams, gaps, badge };
}

function hookNote(status: CaptureStatus | null, osVersion: string | null | undefined): string | null {
	if (status?.state === 'unavailable') {
		return `eBPF capture is unavailable${status.reason ? `: ${status.reason}` : ''}. ${UNAVAILABLE_NOTE}`;
	}
	if (status?.verdict === 'partial') {
		const missingHooks = status.missing_hooks.filter(hook => !isUnsupportedHook(hook, osVersion));
		if (missingHooks.length > 0) {
			return `Some kernel hooks did not attach (${missingHooks.join(', ')}). Those file operations are not counted.`;
		}
	}
	return null;
}

export function CaptureCoverageList({ coverage, osVersion }: { coverage: CaptureCoverage; osVersion?: string | null }) {
	const note = hookNote(coverage.status, osVersion);
	if (!coverage.recording) {
		return (
			<div className="sw-sysempty">Continuous attribution is off in Settings, so capture coverage is not recorded.</div>
		);
	}
	const window = `${Math.round(coverage.window_seconds / 3600)}h`;
	return (
		<>
			{note && <p className="sw-sysnote">{note}</p>}
			{coverage.pools.length === 0 && <div className="sw-sysempty">No monitored pools.</div>}
			<section className="sw-compat__group">
				{coverage.pools.map(pool => {
					const { streams, gaps, badge } = poolCaptureState(pool, coverage.status);
					return (
						<div key={pool.pool} className={'sw-compat__row sw-compat__row--' + ROW[badge.tone]}>
							<div className="sw-capture__head">
								<span className="sw-compat__name">{pool.pool}</span>
								<Badge tone={badge.tone}>{badge.label}</Badge>
							</div>
							<div className="sw-compat__vals sw-capture__streams">
								{streams.map(({ stream, state }) => (
									<span key={stream} className="sw-capture__stream">
										<span className="sw-compat__label">{STREAM_NAMES[stream]}</span>
										<span className={'sw-capture__state sw-capture__state--' + state.tone}>{state.label}</span>
									</span>
								))}
							</div>
							{gaps.length > 0 && (
								<div className="sw-compat__detail">
									Capture loss in the last {window}:{' '}
									{gaps
										.map(g => `${STREAM_NAMES[g.stream].toLowerCase()} ${fmtDur(g.coverage.gap_seconds * 1000)}`)
										.join(', ')}
									.
								</div>
							)}
							{pool.has_zvols && (
								<div className="sw-compat__detail">
									Has zvols. SpinWatch can't see zvol I/O, so it may not name what wakes this pool.
								</div>
							)}
						</div>
					);
				})}
			</section>
		</>
	);
}
