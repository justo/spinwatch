import type { CaptureDrainSummary, CaptureHookState } from '@spinwatch/shared';
import { Card } from '../ui/Card';
import { Badge } from '../ui/Badge';
import { UNAVAILABLE_NOTE } from '../CaptureCoverageList';
import { HOOK_MIN_RELEASE, isUnsupportedHook } from '../captureHooks';
import { useTimeFormat } from '../../hooks/useTimeFormat';
import type { CaptureConnection, CaptureHealth } from '../../hooks/useCaptureHealth';
import {
	SPARK_DRAINS,
	dropLog,
	drainStats,
	fmtMs,
	fmtRate,
	hookSeries,
	isEnhancedHook,
	perSecond,
	streamFill,
} from './captureHealth';

type Tone = 'ok' | 'warn' | 'alert' | 'neutral';
type HookDisplay = { hook: string; state: CaptureHookState | 'unsupported' };

const HOOK_STATE: Record<HookDisplay['state'], { label: string; tone: Tone }> = {
	attached: { label: 'Attached', tone: 'ok' },
	missing: { label: 'Missing', tone: 'alert' },
	off: { label: 'Off', tone: 'neutral' },
	unsupported: { label: 'Unsupported', tone: 'neutral' },
};

const WRITER_STATE: Record<CaptureDrainSummary['writers']['state'], { label: string; tone: Tone }> = {
	on: { label: 'On', tone: 'ok' },
	off: { label: 'Off', tone: 'neutral' },
	unsupported: { label: 'Unsupported', tone: 'neutral' },
	failed: { label: 'Failed', tone: 'alert' },
};

function useClock() {
	const { hour12 } = useTimeFormat();
	return (ms: number) =>
		new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12 });
}

export function Sparkline({
	values,
	tone = 'accent',
	label,
}: {
	values: number[];
	tone?: 'accent' | 'alert';
	label: string;
}) {
	const max = Math.max(1, ...values);
	return (
		<svg
			className={'sw-ebpf__spark sw-ebpf__spark--' + tone}
			viewBox={`0 0 ${Math.max(values.length, 1)} 1`}
			preserveAspectRatio="none"
			role="img"
			aria-label={label}
		>
			{values.map((v, i) => (v > 0 ? <rect key={i} x={i + 0.1} width={0.8} y={1 - v / max} height={v / max} /> : null))}
		</svg>
	);
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: Tone }) {
	return (
		<div className="sw-ebpf__stat">
			<dt className="eyebrow">{label}</dt>
			<dd className={'sw-num' + (tone && tone !== 'neutral' ? ' sw-num--' + tone : '')}>{value}</dd>
		</div>
	);
}

function statusBadge(
	health: CaptureHealth | null,
	connection: CaptureConnection,
	hooks: HookDisplay[],
): { tone: Tone; label: string; note: string | null } {
	if (connection === 'disconnected') {
		return { tone: 'alert', label: 'Disconnected', note: 'Live updates stopped. Retrying every few seconds.' };
	}
	if (!health) return { tone: 'neutral', label: 'Connecting', note: null };
	if (health.state === 'unreachable') {
		return { tone: 'alert', label: 'Probe unreachable', note: health.reason };
	}
	if (health.state === 'starting') return { tone: 'neutral', label: 'Starting', note: health.reason };
	if (health.state === 'unavailable') {
		const held = health.summaries.length > 0 ? ' The drains below are from before capture stopped.' : '';
		return {
			tone: 'alert',
			label: 'Unavailable',
			note: `eBPF capture is unavailable${health.reason ? `: ${health.reason}` : ''}. ${UNAVAILABLE_NOTE}${held}`,
		};
	}
	if (connection === 'connecting') return { tone: 'warn', label: 'Reconnecting', note: null };
	const missing = hooks.filter(h => h.state === 'missing').map(h => h.hook);
	const hasUnsupported = hooks.some(h => h.state === 'unsupported');
	const note = hasUnsupported
		? missing.length
			? `not counted on this kernel: ${missing.join(', ')}`
			: null
		: health.reason;
	if (missing.length > 0) return { tone: 'warn', label: 'eBPF · limited hooks', note };
	return { tone: 'ok', label: 'eBPF', note };
}

export function CaptureHealthPanel({
	health,
	connection,
	osVersion,
}: {
	health: CaptureHealth | null;
	connection: CaptureConnection;
	osVersion?: string | null;
}) {
	const clock = useClock();
	const hooks = (health?.hooks ?? []).map<HookDisplay>(h =>
		h.state === 'missing' && isUnsupportedHook(h.hook, osVersion) ? { ...h, state: 'unsupported' } : h,
	);
	const status = statusBadge(health, connection, hooks);
	const summaries = health?.summaries ?? [];
	const last = summaries.at(-1);
	const live = health?.state === 'active';
	return (
		<section className="sw-ebpf" aria-label="eBPF capture health">
			<div className="sw-ebpf__status">
				<Badge tone={status.tone}>{status.label}</Badge>
				<span className="header-meta">
					{last ? `${summaries.length} drains · last ${clock(last.at_ms)}` : 'No drains yet'}
				</span>
			</div>
			{status.note && <p className="sw-sysnote sw-ebpf__note">{status.note}</p>}
			{health && summaries.length > 0 && (
				<div className="sw-ebpf__grid">
					<HooksCard hooks={hooks} summaries={summaries} live={live} />
					<DrainsCard summaries={summaries} />
					<StreamsCard summaries={summaries} clock={clock} />
					<DropsCard summaries={summaries} clock={clock} />
					<BacklogCard health={health} clock={clock} />
					<WritersCard summaries={summaries} clock={clock} live={live} />
				</div>
			)}
		</section>
	);
}

function HooksCard({
	hooks,
	summaries,
	live,
}: {
	hooks: HookDisplay[];
	summaries: CaptureDrainSummary[];
	live: boolean;
}) {
	const missing = hooks.filter(h => h.state === 'missing').length;
	const names = hooks.length > 0 ? hooks.map(h => h.hook) : Object.keys(summaries.at(-1)?.hook_calls ?? {});
	const states = new Map(hooks.map(h => [h.hook, h.state]));
	const enhanced = names.filter(isEnhancedHook);
	const row = (hook: string) => {
		const state = states.get(hook);
		const shown = state ? HOOK_STATE[state] : null;
		const release = HOOK_MIN_RELEASE.get(hook);
		return (
			<tr key={hook} className={state === 'off' || state === 'unsupported' ? 'sw-ebpf__row--muted' : undefined}>
				<td>
					<div className="sw-ebpf__name">
						<span className="sw-ebpf__hook">{hook}</span>
						{shown && state !== 'attached' && <Badge tone={live ? shown.tone : 'neutral'}>{shown.label}</Badge>}
						{release && (
							<span title={`Only available on TrueNAS ${release} and later`}>
								<Badge tone="neutral">{release}+</Badge>
							</span>
						)}
					</div>
				</td>
				<td className="sw-ebpf__num sw-num">{fmtRate(perSecond(summaries, s => s.hook_calls[hook] ?? 0))}</td>
				<td className="sw-ebpf__sparkcol">
					<Sparkline values={hookSeries(summaries, hook)} label={`${hook} calls per drain`} />
				</td>
			</tr>
		);
	};
	return (
		<div className="sw-ebpf__hooks">
			<Card title="Hooks" meta={missing > 0 ? `${missing} missing` : `${names.length} hooks`} flush>
				{names.length === 0 ? (
					<div className="sw-sysempty">No hooks reported.</div>
				) : (
					<table className="data-table sw-ebpf__table">
						<thead>
							<tr>
								<th>Hook</th>
								<th className="sw-ebpf__num">Calls/s</th>
								<th className="sw-ebpf__sparkcol">{SPARK_DRAINS} s</th>
							</tr>
						</thead>
						<tbody>{names.filter(h => !isEnhancedHook(h)).map(row)}</tbody>
						{enhanced.length > 0 && (
							<tbody>
								<tr className="sw-ebpf__group">
									<th colSpan={3} scope="colgroup">
										Enhanced tracing
									</th>
								</tr>
								{enhanced.map(row)}
							</tbody>
						)}
					</table>
				)}
			</Card>
		</div>
	);
}

function DrainsCard({ summaries }: { summaries: CaptureDrainSummary[] }) {
	const stats = drainStats(summaries);
	return (
		<Card title="Drains" meta="kernel map reads">
			{!stats ? (
				<div className="sw-sysempty">No drains yet.</div>
			) : (
				<>
					<dl className="sw-ebpf__stats">
						<Stat label="Last minute" value={`${stats.perMinute}`} tone={stats.perMinute < 55 ? 'warn' : undefined} />
						<Stat label="Last" value={`${fmtMs(stats.lastMs)} ms`} />
						<Stat label="Median" value={`${fmtMs(stats.medianMs)} ms`} />
						<Stat label="Max" value={`${fmtMs(stats.maxMs)} ms`} />
						<Stat label="Late" value={`${stats.late}`} tone={stats.late > 0 ? 'warn' : undefined} />
					</dl>
					<Sparkline values={stats.durations} label="Drain duration per drain" />
				</>
			)}
		</Card>
	);
}

function StreamsCard({ summaries, clock }: { summaries: CaptureDrainSummary[]; clock: (ms: number) => string }) {
	const fills = streamFill(summaries);
	return (
		<Card title="Stream fill" meta="keys per drain / map capacity">
			{fills.length === 0 ? (
				<div className="sw-sysempty">No streams drained yet.</div>
			) : (
				<ul className="sw-ebpf__fills">
					{fills.map(f => {
						const pct = f.capacity > 0 ? (f.rows / f.capacity) * 100 : 0;
						const peak = f.capacity > 0 ? (f.peak / f.capacity) * 100 : 0;
						const tone = peak >= 90 ? 'alert' : peak >= 60 ? 'warn' : 'ok';
						return (
							<li key={f.stream} className="sw-ebpf__fill">
								<div className="sw-ebpf__fillhead">
									<span className="sw-ebpf__hook">{f.stream}</span>
									<span className="sw-num">
										{f.rows.toLocaleString()} / {f.capacity.toLocaleString()}
									</span>
								</div>
								<div className={'sw-ebpf__meter sw-ebpf__meter--' + tone}>
									<span style={{ width: `${Math.min(100, pct)}%` }} />
									<i
										style={{ left: `${Math.min(100, peak)}%` }}
										title={`Peak ${f.peak.toLocaleString()} at ${clock(f.peakAt)}`}
									/>
								</div>
								<div className="sw-ebpf__fillnote">
									Peak {f.peak.toLocaleString()} ({peak < 1 && peak > 0 ? '<1' : Math.round(peak)}%) at{' '}
									{clock(f.peakAt)}
									{f.errors > 0 && (
										<span className="sw-ebpf__err">
											{' '}
											· {f.errors} {f.errors === 1 ? 'error' : 'errors'}: {f.lastError}
										</span>
									)}
								</div>
							</li>
						);
					})}
				</ul>
			)}
		</Card>
	);
}

function DropsCard({ summaries, clock }: { summaries: CaptureDrainSummary[]; clock: (ms: number) => string }) {
	const { totals, recent } = dropLog(summaries);
	const total = totals.reduce((sum, [, n]) => sum + n, 0);
	return (
		<Card title="Drops" meta={total > 0 ? `${total.toLocaleString()} in window` : 'none in window'}>
			<Sparkline
				values={summaries.slice(-SPARK_DRAINS).map(s => Object.values(s.drops).reduce((a, b) => a + b, 0))}
				tone="alert"
				label="Drops per drain"
			/>
			{totals.length === 0 ? (
				<div className="sw-sysempty">
					No events dropped in the last {Math.max(1, Math.round(summaries.length / 60))} min.
				</div>
			) : (
				<>
					<dl className="sw-ebpf__stats">
						{totals.map(([reason, n]) => (
							<Stat key={reason} label={reason} value={n.toLocaleString()} tone="alert" />
						))}
					</dl>
					<ol className="sw-ebpf__log">
						{recent.slice(0, 12).map(d => (
							<li key={`${d.at_ms}-${d.reason}`}>
								<span className="sw-num">{clock(d.at_ms)}</span>
								<span className="sw-ebpf__hook">{d.reason}</span>
								<span className="sw-num sw-num--alert">×{d.count.toLocaleString()}</span>
							</li>
						))}
					</ol>
				</>
			)}
		</Card>
	);
}

function BacklogCard({ health, clock }: { health: CaptureHealth; clock: (ms: number) => string }) {
	const { summaries, core } = health;
	const feed = summaries.at(-1)?.feed;
	const evicted = feed && summaries[0] ? feed.dropped - summaries[0].feed.dropped : 0;
	return (
		<Card title="Probe → core" meta="/io/drain feed">
			<dl className="sw-ebpf__stats">
				<Stat label="Waiting" value={feed ? feed.waiting.toLocaleString() : '—'} />
				<Stat
					label="Evicted"
					value={feed ? `${feed.dropped.toLocaleString()}` : '—'}
					tone={evicted > 0 ? 'alert' : undefined}
				/>
			</dl>
			<Sparkline values={summaries.map(s => s.feed.waiting)} label="Rows waiting for core per drain" />
			{feed && <p className="sw-ebpf__fillnote">Next seq {feed.next_seq}</p>}
			<dl className="sw-ebpf__stats">
				<Stat
					label="Core drained"
					value={core.drained_at_ms ? clock(core.drained_at_ms) : 'never'}
					tone={core.drained_at_ms ? undefined : 'warn'}
				/>
				<Stat label="Rows ingested" value={core.rows === null ? '—' : core.rows.toLocaleString()} />
				<Stat label="Cursor lag" value={core.lag === null ? '—' : core.lag.toLocaleString()} />
			</dl>
			{core.drained_at_ms === null && (
				<p className="sw-ebpf__fillnote">Core drains the feed only while continuous attribution is on.</p>
			)}
		</Card>
	);
}

function WritersCard({
	summaries,
	clock,
	live,
}: {
	summaries: CaptureDrainSummary[];
	clock: (ms: number) => string;
	live: boolean;
}) {
	const last = summaries.at(-1);
	if (!last) {
		return (
			<Card title="Writer tracing">
				<div className="sw-sysempty">No drains yet.</div>
			</Card>
		);
	}
	const { state, settled_ms } = last.writers;
	const shown = WRITER_STATE[state] ?? { label: state, tone: 'neutral' as Tone };
	const unverified = summaries.reduce((n, s) => n + (s.writers.unverified ?? 0), 0);
	return (
		<Card title="Writer tracing" meta={<Badge tone={live ? shown.tone : 'neutral'}>{shown.label}</Badge>}>
			<dl className="sw-ebpf__stats">
				<Stat label="Settled" value={settled_ms ? clock(settled_ms) : '—'} />
				<Stat label="Settle lag" value={settled_ms ? `${fmtMs(last.at_ms - settled_ms)} ms` : '—'} />
				<Stat
					label="Unverified rows (10 min)"
					value={String(unverified)}
					tone={live && unverified > 0 ? 'warn' : undefined}
				/>
			</dl>
		</Card>
	);
}
