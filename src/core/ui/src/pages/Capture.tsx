import { Card } from '../components/ui/Card';
import { Badge } from '../components/ui/Badge';
import { StatPill } from '../components/ui/StatPill';
import { useCapture } from '../hooks/useCapture';
import type { CaptureRun, ProgressSample } from '../api';

const STATE_TONE = { running: 'ok', stale: 'warn', stopped: 'neutral' } as const;
const STATE_LABEL = { running: 'Running', stale: 'Stalled', stopped: 'Stopped' } as const;

function duration(seconds: number): string {
	if (seconds < 60) return `${seconds}s`;
	const m = Math.floor(seconds / 60);
	if (m < 60) return `${m}m`;
	const h = Math.floor(m / 60);
	if (h < 48) return `${h}h ${m % 60}m`;
	return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function bytes(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function when(unix: number): string {
	if (!unix) return '—';
	return new Date(unix * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
}

function Field({ label, value }: { label: string; value: string }) {
	return (
		<div className="sw-sysfield">
			<span className="sw-sysfield__label">{label}</span>
			<span className="sw-sysfield__value">{value}</span>
		</div>
	);
}

// The kernel's zevent ring is bounded and a follower that falls behind loses
// events for good — the one risk gating #227, and most of why the capture
// exists. Hence a meter rather than a field.
function RingMeter({ run }: { run: CaptureRun }) {
	if (run.ring_limit <= 0) {
		return (
			<div className="sw-sysempty">
				The kernel's ring size could not be read (
				<span className="sw-mono">/sys/module/zfs/parameters/zfs_zevent_len_max</span>), so headroom is unknown.
			</div>
		);
	}

	const pct = Math.min(100, Math.round((run.ring_used / run.ring_limit) * 100));
	const saturated = run.ring_used >= run.ring_limit;
	const tone = saturated ? 'alert' : pct >= 75 ? 'warn' : 'ok';

	return (
		<>
			<div className="sw-ringmeter">
				<div className={`sw-ringmeter__fill sw-ringmeter__fill--${tone}`} style={{ width: `${pct}%` }} />
			</div>
			<div className="sw-sysempty">
				{run.ring_used} of {run.ring_limit} slots used ({pct}%).{' '}
				{saturated
					? 'The ring is full — events were almost certainly dropped. A stream follower cannot be trusted at this rate without draining faster.'
					: 'Headroom remaining, so nothing has been dropped at this sampling.'}
			</div>
		</>
	);
}

// The live answer to "how far along is it, and is it slowing down?" — read from
// the scan line, the only place ZFS reports it.
function ResilverProgress({ run }: { run: CaptureRun }) {
	const samples = run.progress;
	if (samples.length === 0) {
		return (
			<div className="sw-sysempty">
				No scan line sampled yet. This fills in once a scrub or resilver is running on{' '}
				<span className="sw-mono">{run.pool || 'the pool'}</span>.
			</div>
		);
	}

	const latest = samples[samples.length - 1]!;
	const withPercent = samples.filter((s): s is ProgressSample & { percent: number } => s.percent !== null);
	const done = latest.percent !== null && latest.percent >= 100;

	return (
		<>
			{latest.percent !== null && (
				<div className="sw-ringmeter">
					<div
						className={'sw-ringmeter__fill sw-ringmeter__fill--' + (done ? 'ok' : 'accent')}
						style={{ width: `${Math.min(100, latest.percent)}%` }}
					/>
				</div>
			)}
			<Field label="Operation" value={latest.kind ?? 'unrecognised'} />
			<Field label="Done" value={latest.percent !== null ? `${latest.percent.toFixed(2)}%` : 'not reported'} />
			<Field label="Rate" value={latest.rate ? `${latest.rate}/s` : 'not reported'} />
			<Field label="Time left" value={latest.eta ?? (done ? 'complete' : 'not reported')} />
			<Field label="Sampled" value={`${samples.length}x - last ${when(latest.at)}`} />

			{latest.percent === null && <div className="sw-sysempty sw-mono">{latest.text}</div>}

			{withPercent.length > 1 && (
				<div className="sw-table-wrap" style={{ marginTop: 12 }}>
					<table className="sw-table">
						<thead>
							<tr>
								<th>Sampled</th>
								<th className="sw-table__num">Done</th>
								<th className="sw-table__num">Rate</th>
								<th className="sw-table__num">Left</th>
							</tr>
						</thead>
						<tbody>
							{withPercent
								.slice(-12)
								.reverse()
								.map(s => (
									<tr key={s.at}>
										<td className="sw-mono">{when(s.at)}</td>
										<td className="sw-table__num sw-mono">{s.percent.toFixed(2)}%</td>
										<td className="sw-table__num sw-mono">{s.rate ? `${s.rate}/s` : '-'}</td>
										<td className="sw-table__num sw-mono">{s.eta ?? '-'}</td>
									</tr>
								))}
						</tbody>
					</table>
				</div>
			)}
		</>
	);
}

function ClassHistogram({ run }: { run: CaptureRun }) {
	if (run.zevents.classes.length === 0) {
		return <div className="sw-sysempty">No events recorded yet.</div>;
	}
	const max = run.zevents.classes[0]?.count ?? 1;
	return (
		<div className="sw-classbars">
			{run.zevents.classes.map(c => (
				<div key={c.class} className="sw-classbar">
					<span className="sw-classbar__label sw-mono" title={c.class}>
						{c.class}
					</span>
					<span className="sw-classbar__track">
						<span className="sw-classbar__fill" style={{ width: `${Math.max(2, (c.count / max) * 100)}%` }} />
					</span>
					<span className="sw-classbar__count sw-mono">{c.count}</span>
				</div>
			))}
		</div>
	);
}

// Confirms a replacement capture is running and shows enough of what it holds
// to tell a working capture from a silently dead one. Read-only by design: the
// script needs `zpool events -f` on the host, which core cannot reach.
export default function Capture() {
	const status = useCapture();

	if (status === null) return <div className="sw-sysempty">Loading…</div>;

	if (!status.configured || !status.run) {
		return (
			<div className="sw-sysgrid">
				<Card title="Replacement capture" meta={<Badge tone="neutral">Not started</Badge>}>
					<div className="sw-sysempty sw-capture-empty">
						<p>
							No capture has been recorded in <span className="sw-mono">{status.dir ?? 'the capture directory'}</span>.
						</p>
						<p>
							Run this on the NAS host as root before pulling the drive — it follows the kernel event stream for the
							whole replacement and snapshots <span className="sw-mono">zpool status</span>, SMART and{' '}
							<span className="sw-mono">disk.query</span> at each stage you mark:
						</p>
						<pre className="sw-mono sw-capture-cmd">
							bash tools/replace-capture/capture.sh start --pool YOURPOOL{'\n'}
							bash tools/replace-capture/capture.sh snapshot pre-pull{'\n'}
							bash tools/replace-capture/capture.sh snapshot post-insert{'\n'}
							bash tools/replace-capture/capture.sh stop
						</pre>
						<p>
							Point <span className="sw-mono">--dir</span> at a path this container can see; the default is{' '}
							<span className="sw-mono">/data/capture</span>. See{' '}
							<span className="sw-mono">tools/replace-capture/README.md</span>.
						</p>
					</div>
				</Card>
			</div>
		);
	}

	const run = status.run;
	const now = Math.floor(Date.now() / 1000);
	const elapsed = duration((run.stopped_at ?? now) - run.started_at);

	return (
		<div className="sw-sysgrid">
			<Card
				title="Replacement capture"
				meta={<Badge tone={STATE_TONE[run.state]}>{STATE_LABEL[run.state]}</Badge>}
				accent={run.state === 'stale'}
			>
				{run.state === 'stale' && (
					<div className="sw-sysempty">
						The capture never stopped cleanly but its heartbeat has gone quiet — the script was killed, or the host
						rebooted. Anything after the last heartbeat is missing. Re-run <span className="sw-mono">start</span> to
						begin a fresh run.
					</div>
				)}
				<Field label="Run" value={run.run_id} />
				<Field label="Pool" value={run.pool || 'not recorded'} />
				<Field label="Host" value={run.host || 'not recorded'} />
				<Field label="Started" value={when(run.started_at)} />
				<Field label={run.stopped_at ? 'Ran for' : 'Running for'} value={elapsed} />
				<Field
					label="Follower"
					value={run.follower_alive ? `alive (zpool events -f)` : run.stopped_at ? 'stopped' : 'not running'}
				/>
				{run.resumed_at.length > 0 && (
					<Field
						label="Resumed"
						value={`${run.resumed_at.length}× — last ${when(run.resumed_at[run.resumed_at.length - 1]!)}`}
					/>
				)}
				{run.note && <Field label="Note" value={run.note} />}
				{run.resumed_at.length > 0 && (
					<div className="sw-sysempty">
						The event log has {run.resumed_at.length === 1 ? 'a gap' : `${run.resumed_at.length} gaps`} where the
						capture was interrupted — a reboot for a cold swap, most likely. The kernel's ring does not survive one, so
						events in those windows were never recorded. Do not read them as a quiet pool.
					</div>
				)}
			</Card>

			<div className="sw-stat-row sw-stat-row--3">
				<StatPill label="Events captured" value={run.zevents.count} />
				<StatPill label="Stages" value={run.stages.length} />
				<StatPill label="Event log" value={bytes(run.zevents.bytes)} />
			</div>

			<Card title="Resilver / scrub progress" accent={run.progress.length > 0}>
				<ResilverProgress run={run} />
			</Card>

			<Card title="Kernel event ring headroom">
				<RingMeter run={run} />
			</Card>

			<Card title="Stages" flush>
				{run.stages.length === 0 ? (
					<div className="sw-sysempty" style={{ padding: '0 16px 12px' }}>
						No snapshots yet. Mark one with <span className="sw-mono">capture.sh snapshot &lt;name&gt;</span>.
					</div>
				) : (
					<div className="sw-table-wrap">
						<table className="sw-table">
							<thead>
								<tr>
									<th>#</th>
									<th>Stage</th>
									<th>Taken</th>
									<th className="sw-table__num">Files</th>
									<th className="sw-table__num">Size</th>
									<th>Notes</th>
								</tr>
							</thead>
							<tbody>
								{run.stages.map(stage => (
									<tr key={stage.seq}>
										<td className="sw-mono">{stage.seq}</td>
										<td className="sw-mono">{stage.name}</td>
										<td>{when(stage.at)}</td>
										<td className="sw-table__num">{stage.files.length}</td>
										<td className="sw-table__num">{bytes(stage.bytes)}</td>
										<td>
											{stage.note}
											{stage.errors.length > 0 && (
												<span className="sw-capture-skip">
													{stage.note ? ' · ' : ''}skipped: {stage.errors.join('; ')}
												</span>
											)}
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
			</Card>

			<Card title="Event classes" meta={`${run.zevents.classes.length} distinct`}>
				<ClassHistogram run={run} />
			</Card>

			<Card title="Most recent events" flush>
				{run.zevents.recent.length === 0 ? (
					<div className="sw-sysempty" style={{ padding: '0 16px 12px' }}>
						Nothing captured yet.
					</div>
				) : (
					<div className="sw-table-wrap">
						<table className="sw-table">
							<thead>
								<tr>
									<th>Time</th>
									<th>Class</th>
								</tr>
							</thead>
							<tbody>
								{[...run.zevents.recent].reverse().map((event, i) => (
									<tr key={`${event.at}-${i}`}>
										<td className="sw-mono">{event.at}</td>
										<td className="sw-mono">{event.class}</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
			</Card>
		</div>
	);
}
