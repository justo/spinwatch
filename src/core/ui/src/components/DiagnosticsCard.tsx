import { useRef, useState } from 'react';
import { DIAGNOSTIC_LOG_HOURS, type DiagnosticReason, type DiagnosticSection } from '@spinwatch/shared';
import { api } from '../api';
import { Button } from './ui/Button';
import { Card } from './ui/Card';

const sections: { value: DiagnosticSection; label: string; description: string }[] = [
	{ value: 'drives', label: 'Drives', description: 'Drive and pool layout' },
	{ value: 'activity', label: 'Activity', description: 'Recent wakes and I/O' },
	{ value: 'processes', label: 'Processes', description: 'Process recognition' },
	{ value: 'logs', label: 'Logs', description: `Last ${DIAGNOSTIC_LOG_HOURS} hours` },
];

function issueTemplate(reason: DiagnosticReason) {
	const recognition = reason === 'process-recognition' ? '\n## Software name (if known)\n' : '';
	return `## What happened?

## What did you expect?

## Steps to reproduce
1.
${recognition}
## Diagnostics
Attach spinwatch-diagnostics.txt.
`;
}

export function DiagnosticsCard() {
	const [reason, setReason] = useState<DiagnosticReason>('bug');
	const [selected, setSelected] = useState<DiagnosticSection[]>([]);
	const [includeNames, setIncludeNames] = useState(false);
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
			const report = await api.createDiagnosticReport({
				reason,
				sections: selected,
				identifiers: includeNames ? 'included' : 'labelled',
			});
			if (revision.current === current) setPreview(JSON.stringify(report, null, 2));
		} catch (err) {
			if (revision.current === current) setError(err instanceof Error ? err.message : String(err));
		} finally {
			if (revision.current === current) setLoading(false);
		}
	}

	function download() {
		if (preview === null) return;
		const url = URL.createObjectURL(new Blob([preview], { type: 'text/plain' }));
		const link = document.createElement('a');
		link.href = url;
		link.download = 'spinwatch-diagnostics.txt';
		document.body.appendChild(link);
		link.click();
		link.remove();
		// Firefox and Safari read the URL after this task, so revoking it now can cancel the download.
		setTimeout(() => URL.revokeObjectURL(url), 60_000);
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
					<legend className="sw-set-label">Include</legend>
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
					<label>
						<input
							type="checkbox"
							aria-label="Real names"
							checked={includeNames}
							onChange={e => {
								invalidate();
								setIncludeNames(e.target.checked);
							}}
						/>{' '}
						<span>
							Real names
							<span className="sw-set-help sw-diagnostics-description">
								Names, serials, paths, command lines and log text
							</span>
						</span>
					</label>
					{includeNames && (
						<div className="sw-set-status sw-set-status--warn" role="note">
							We scrub secrets, but a password passed to a program as an argument may still appear.
						</div>
					)}
				</fieldset>
				<div className="sw-set-actions">
					<Button variant="primary" onClick={createPreview} disabled={loading}>
						{loading ? 'Preparing…' : 'Preview report'}
					</Button>
					<Button onClick={download} disabled={preview === null}>
						Download report
					</Button>
				</div>
				{error && (
					<div className="sw-set-status sw-set-status--alert" role="alert">
						Could not prepare report: {error}
					</div>
				)}
				{preview !== null && (
					<pre className="sw-diagnostics-preview" tabIndex={0} aria-label="Diagnostic report preview">
						{preview}
					</pre>
				)}
				<div className="sw-diagnostics-handoff">
					<p>
						Attach the file to a{' '}
						<a href="https://github.com/justo/spinwatch/issues/new" target="_blank" rel="noreferrer">
							new issue
						</a>
						.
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
