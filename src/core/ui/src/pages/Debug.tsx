import { useState } from 'react';
import { Card } from '../components/ui/Card';
import { useTimeFormat, fmtDatetime } from '../hooks/useTimeFormat';
import { RequestError } from '../components/ui/RequestError';
import { useRequest } from '../hooks/useRequest';
import { api } from '../api';
import { useCaptureHealth } from '../hooks/useCaptureHealth';
import { useSystemInfo } from '../hooks/useSystemInfo';
import { CaptureHealthPanel } from '../components/debug/CaptureHealthPanel';
import { captureHostRelease } from '../components/captureHooks';

type Row = Record<string, unknown>;

const TS_COLS = new Set([
	'recorded_at',
	'woken_at',
	'joined_at',
	'left_at',
	'created_at',
	'updated_at',
	'last_ping',
	'first_event_at',
	'last_event_at',
]);

function fmtCell(col: string, val: unknown, hour12: boolean): { text: string; muted: boolean } {
	if (val === null || val === undefined) return { text: '—', muted: true };
	if (typeof val === 'number' && TS_COLS.has(col)) return { text: fmtDatetime(val, hour12), muted: false };
	const s = String(val);
	return { text: s.length > 48 ? s.slice(0, 46) + '…' : s, muted: false };
}

function DbTable({ name, rows }: { name: string; rows: Row[] }) {
	const { hour12 } = useTimeFormat();
	const [open, setOpen] = useState(false);
	const cols = rows.length > 0 ? Object.keys(rows[0]) : [];

	return (
		<div style={{ marginBottom: '1rem' }}>
			<button
				onClick={() => setOpen(o => !o)}
				style={{
					display: 'flex',
					alignItems: 'baseline',
					gap: '0.75rem',
					background: 'none',
					border: 'none',
					padding: '0.25rem 0',
					cursor: 'pointer',
					width: '100%',
					textAlign: 'left',
				}}
			>
				<span
					style={{
						fontSize: '0.65rem',
						color: 'var(--color-muted)',
						userSelect: 'none',
						lineHeight: 1,
						alignSelf: 'center',
					}}
				>
					{open ? '▼' : '▶'}
				</span>
				<h3
					style={{
						margin: 0,
						fontSize: '0.95rem',
						fontFamily: 'monospace',
						color: 'var(--color-text)',
					}}
				>
					{name}
				</h3>
				<span style={{ fontSize: '0.75rem', color: 'var(--color-muted)' }}>{rows.length} rows</span>
			</button>

			{open && (
				<div style={{ marginTop: '0.5rem', marginBottom: '1rem' }}>
					{rows.length === 0 ? (
						<p style={{ fontSize: '0.8rem', color: 'var(--color-muted)', margin: 0 }}>empty</p>
					) : (
						<div style={{ overflowX: 'auto' }}>
							<table className="data-table" style={{ fontSize: '0.78rem', tableLayout: 'auto', width: '100%' }}>
								<thead>
									<tr>
										{cols.map(c => (
											<th key={c} style={{ fontFamily: 'monospace', whiteSpace: 'nowrap' }}>
												{c}
											</th>
										))}
									</tr>
								</thead>
								<tbody>
									{rows.map((row, i) => (
										<tr key={i}>
											{cols.map(c => {
												const { text, muted } = fmtCell(c, row[c], hour12);
												return (
													<td
														key={c}
														style={{
															fontFamily: 'monospace',
															whiteSpace: 'nowrap',
															color: muted ? 'var(--color-muted)' : undefined,
														}}
													>
														{text}
													</td>
												);
											})}
										</tr>
									))}
								</tbody>
							</table>
						</div>
					)}
				</div>
			)}
		</div>
	);
}

const TABLE_ORDER = [
	'disks',
	'pool_memberships',
	'disk_states',
	'wake_events',
	'wake_attributions',
	'daemon_status',
	'config',
];

async function readDebug() {
	const rows = await api.getDebug();
	return { rows, at: new Date() };
}

export default function Debug() {
	const { data, error, pending, retry } = useRequest(readDebug);
	const { hour12 } = useTimeFormat();
	const capture = useCaptureHealth();
	const host = useSystemInfo();

	return (
		<div>
			<div className="page-header">
				<span className="page-title">Debug</span>
				<div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
					{data && (
						<span className="header-meta">
							as of {data.at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12 })}
						</span>
					)}
					<button type="button" className="sw-btn sw-btn--secondary" onClick={retry} disabled={pending}>
						{pending ? 'Loading…' : 'Refresh'}
					</button>
				</div>
			</div>

			<div className="page-content">
				<h2 className="sw-ebpf__title">eBPF capture</h2>
				<CaptureHealthPanel
					health={capture.health}
					connection={capture.connection}
					osVersion={captureHostRelease(host.data)}
				/>
				{error && (
					<RequestError retry={retry} pending={pending} stale={!!data}>
						Could not load debug data.
					</RequestError>
				)}
				{!data && error ? null : !data ? (
					<div className="loading">Loading…</div>
				) : (
					<Card title="Raw tables" meta={`${TABLE_ORDER.length} tables`}>
						{TABLE_ORDER.map(name => (
							<DbTable key={name} name={name} rows={data.rows[name] ?? []} />
						))}
					</Card>
				)}
			</div>
		</div>
	);
}
