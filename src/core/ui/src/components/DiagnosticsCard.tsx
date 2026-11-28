import { useRef, useState } from 'react';
import { DIAGNOSTIC_LOG_HOURS, type DiagnosticReason, type DiagnosticSection } from '@spinwatch/shared';
import { api } from '../api';
import { Button } from './ui/Button';
import { Card } from './ui/Card';

const sections: { value: DiagnosticSection; label: string; description: string }[] = [
	{ value: 'drives', label: 'Drives', description: 'Drive and pool topology' },
	{ value: 'activity', label: 'Activity', description: 'Wakes and I/O from the last seven days' },
	{ value: 'processes', label: 'Processes', description: 'Recognition of processes observed in the last seven days' },
	{
		value: 'logs',
		label: 'Probe and core logs',
		description: `Log events from the last ${DIAGNOSTIC_LOG_HOURS} hours with private text removed`,
	},
];

function issueTemplate(reason: DiagnosticReason) {
	const recognition =
		reason === 'drive-recognition'
			? '\n## Drive model (optional)\nIf known and public, provide the drive model here.\n'
			: reason === 'process-recognition'
				? '\n## Software name (optional)\nIf known and public, provide the software name here.\n'
				: '';
	return `## What happened?

## What did you expect?

## Steps to reproduce
1.
${recognition}
## Diagnostics
Attach the reviewed spinwatch-diagnostics.txt file to this issue.
`;
}

export function DiagnosticsCard() {
	const [reason, setReason] = useState<DiagnosticReason>('bug');
	const [selected, setSelected] = useState<DiagnosticSection[]>([]);
	const [preview, setPreview] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [copyStatus, setCopyStatus] = useState('');
	const revision = useRef(0);

	function invalidate() {
		revision.current += 1;
		setPreview(null);
		setError(null);
		setLoading(false);
	}

	async function createPreview() {
		const current = ++revision.current;
		setLoading(true);
		setError(null);
		setPreview(null);
		try {
			const report = await api.createDiagnosticReport({ reason, sections: selected });
			if (revision.current === current) setPreview(JSON.stringify(report, null, 2));
		} catch (err) {
			if (revision.current === current) setError(err instanceof Error ? err.message : String(err));
		} finally {
			if (revision.current === current) setLoading(false);
		}
	}

	function download() {
		if (preview === null) return;
		const url = URL.createObjectURL(new Blob([preview], { type: 'application/json' }));
		const link = document.createElement('a');
		link.href = url;
		link.download = 'spinwatch-diagnostics.txt';
		link.click();
		URL.revokeObjectURL(url);
	}

	async function copyTemplate() {
		try {
			await navigator.clipboard.writeText(issueTemplate(reason));
			setCopyStatus('Copied');
		} catch {
			setCopyStatus('Select the template and copy it manually.');
		}
	}

	return (
		<Card title="Diagnostics">
			<div className="sw-diagnostics" id="diagnostics" tabIndex={-1}>
				<p>
					Choose what to include and review the report before sharing. It uses temporary labels in place of names and
					identifiers. You decide where to send the downloaded file.
				</p>
				<label className="sw-diagnostics-field">
					<span className="sw-set-label">Reason</span>
					<select
						className="sw-diagnostics-select"
						value={reason}
						onChange={e => {
							invalidate();
							setReason(e.target.value as DiagnosticReason);
							setCopyStatus('');
						}}
					>
						<option value="bug">Bug report</option>
						<option value="drive-recognition">Drive recognition</option>
						<option value="process-recognition">Process recognition</option>
					</select>
				</label>
				<fieldset className="sw-diagnostics-sections">
					<legend className="sw-set-label">Optional data sections</legend>
					<div className="sw-set-help">Select only the data you want to include.</div>
					{sections.map(section => (
						<label key={section.value}>
							<input
								type="checkbox"
								aria-label={section.label}
								checked={selected.includes(section.value)}
								onChange={e => {
									const checked = e.target.checked;
									invalidate();
									setSelected(previous =>
										checked ? [...previous, section.value] : previous.filter(value => value !== section.value),
									);
								}}
							/>{' '}
							<span>
								{section.label}
								<span className="sw-set-help sw-diagnostics-description">{section.description}</span>
							</span>
						</label>
					))}
				</fieldset>
				<div className="sw-set-actions">
					<Button variant="primary" onClick={createPreview} disabled={loading}>
						{loading ? 'Preparing…' : 'Preview report'}
					</Button>
					<Button onClick={download} disabled={preview === null}>
						Download report (.txt)
					</Button>
				</div>
				{error && (
					<div className="sw-set-status sw-set-status--alert" role="alert">
						Could not prepare report: {error}
					</div>
				)}
				{preview !== null && (
					<>
						<div className="sw-set-label">Report preview</div>
						<pre className="sw-diagnostics-preview" tabIndex={0} aria-label="Diagnostic report preview">
							{preview}
						</pre>
					</>
				)}
				<div className="sw-diagnostics-handoff">
					<div className="sw-set-label">Share your report</div>
					<p>
						After reviewing and downloading the JSON,{' '}
						<a href="https://github.com/justo/spinwatch/issues/new" target="_blank" rel="noreferrer">
							open a new issue
						</a>
						, describe the problem and attach the file. Use the template below to get started.
					</p>
					<textarea
						className="sw-diagnostics-template"
						aria-label="Issue template"
						readOnly
						value={issueTemplate(reason)}
						onFocus={e => e.currentTarget.select()}
					/>
					<div className="sw-set-actions">
						<Button onClick={copyTemplate}>Copy issue template</Button>
						<span className="sw-set-status" role="status">
							{copyStatus}
						</span>
					</div>
				</div>
			</div>
		</Card>
	);
}
