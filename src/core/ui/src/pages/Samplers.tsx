import { useState } from 'react';
import { api, type Sampler, type SamplerRun } from '../api';
import { Card } from '../components/ui/Card';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { useSamplers } from '../hooks/useSamplers';

// Live-validation samplers (#271) — the queue of things we assumed and never
// checked against a real NAS, each with the script that checks it.

const GROUPS = {
	pending: {
		title: 'PENDING',
		meta: 'answers an open question',
		empty: 'Nothing is waiting on hardware right now.',
	},
	kept: {
		title: 'KEPT',
		meta: 're-run after a TrueNAS upgrade or a new drive',
		empty: '',
	},
} as const;

const issueUrl = (issue: number) => `https://github.com/justo/spinwatch/issues/${issue}`;

function downloadOutput(run: SamplerRun) {
	const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
	const url = URL.createObjectURL(new Blob([run.output], { type: 'text/plain' }));
	const a = document.createElement('a');
	a.href = url;
	a.download = `${run.id}-${stamp}.txt`;
	a.click();
	URL.revokeObjectURL(url);
}

function SamplerRow({
	sampler,
	busy,
	onRun,
	error,
}: {
	sampler: Sampler;
	busy: boolean;
	onRun: (s: Sampler) => void;
	error: string | null;
}) {
	return (
		<div className="sw-set-row" data-testid={`sampler-${sampler.id}`}>
			<div>
				<div className="sw-set-label">
					{sampler.title}
					{sampler.wakes_drives && (
						<span className="sw-woke-tag" title="Running this will spin an idle drive up">
							WAKES DRIVES
						</span>
					)}
				</div>
				<div className="sw-set-help">
					{sampler.why}{' '}
					<a href={issueUrl(sampler.issue)} target="_blank" rel="noreferrer" className="sw-linkish">
						#{sampler.issue}
					</a>
				</div>
				{error && <div className="sw-set-help sw-set-help--alert">{error}</div>}
			</div>
			<div className="sw-set-control">
				<Button variant="secondary" onClick={() => onRun(sampler)} disabled={busy}>
					{busy ? 'Running…' : 'Run'}
				</Button>
			</div>
		</div>
	);
}

export default function Samplers() {
	const { samplers, loading } = useSamplers();
	const [confirming, setConfirming] = useState<Sampler | null>(null);
	const [busyId, setBusyId] = useState<string | null>(null);
	const [failed, setFailed] = useState<Record<string, string>>({});
	const [run, setRun] = useState<SamplerRun | null>(null);

	async function execute(sampler: Sampler) {
		setConfirming(null);
		setBusyId(sampler.id);
		setFailed(prev => ({ ...prev, [sampler.id]: '' }));
		try {
			setRun(await api.runSampler(sampler.id));
		} catch (e) {
			setFailed(prev => ({ ...prev, [sampler.id]: e instanceof Error ? e.message : String(e) }));
		} finally {
			setBusyId(null);
		}
	}

	// Confirm only where the script says it spins drives up: on a sleeping pool
	// that creates the very wake the app exists to explain.
	const start = (sampler: Sampler) => (sampler.wakes_drives ? setConfirming(sampler) : execute(sampler));

	if (loading) return <div className="loading">Loading samplers…</div>;

	// The devtools service is the gate and its absence arrives here as null.
	// Nothing explains how to turn it on — this is not a prompt to put a
	// root-capable command runner on a storage box.
	if (samplers === null) return <div className="loading">Not found.</div>;

	return (
		<div className="sw-settings">
			{(['pending', 'kept'] as const).map(group => {
				const rows = samplers.filter(s => s.group === group);
				if (rows.length === 0 && !GROUPS[group].empty) return null;
				return (
					<Card key={group} title={GROUPS[group].title} meta={GROUPS[group].meta}>
						{rows.length === 0 ? (
							<p className="sw-detail-prose sw-detail-empty">{GROUPS[group].empty}</p>
						) : (
							rows.map(s => (
								<SamplerRow key={s.id} sampler={s} busy={busyId === s.id} onRun={start} error={failed[s.id] || null} />
							))
						)}
					</Card>
				);
			})}

			<Modal
				open={confirming !== null}
				title="This will spin drives up"
				danger
				confirmLabel="Run anyway"
				onConfirm={() => confirming && execute(confirming)}
				onCancel={() => setConfirming(null)}
			>
				<p>
					<strong>{confirming?.title}</strong> reads drives in a way that wakes them.
				</p>
				<p>
					On a sleeping pool this creates the very wake SpinWatch exists to explain, and it will show on the timeline.
				</p>
			</Modal>

			<Modal
				open={run !== null}
				title={run ? `${run.title} · ${run.duration_ms.toLocaleString()} ms` : ''}
				wide
				confirmLabel="Download"
				cancelLabel="Close"
				onConfirm={() => run && downloadOutput(run)}
				onCancel={() => setRun(null)}
			>
				{run?.error && <div className="sw-modal__error">{run.error}</div>}
				<pre className="sw-modal__output" data-testid="sampler-output">
					{run?.output || '(no output)'}
				</pre>
				<p className="sw-set-help">Raw, with real identifiers — never commit it as-is.</p>
			</Modal>
		</div>
	);
}
