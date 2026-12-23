import { useMemo, useState } from 'react';
import type { ChangeMarker, NewOperatorMarker } from '@spinwatch/shared';
import { api, type Disk } from '../../api';
import { useNow } from '../../hooks/useNow';
import { Button } from '../ui/Button';
import { ActionError } from '../ui/RequestError';

const pad = (n: number) => String(n).padStart(2, '0');

// `datetime-local` speaks the browser's local time, with no zone.
export function toLocalInput(epochSeconds: number): string {
	const d = new Date(epochSeconds * 1000);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fromLocalInput(value: string): number | null {
	const t = new Date(value).getTime();
	return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

const driveName = (d: Disk) => d.label ?? d.device;

function parseScope(value: string): NewOperatorMarker['scope'] {
	if (value.startsWith('pool:')) return { type: 'pool', pool: value.slice(5) };
	if (value.startsWith('drive:')) return { type: 'drive', disk_id: Number(value.slice(6)) };
	return { type: 'system' };
}

// "I changed something at <time>": an operator marker, so a change SpinWatch cannot
// see (a BIOS setting, a moved dataset) gets a before/after like a detected one.
export function ChangeMarkerForm({ drives, onCreated }: { drives: Disk[]; onCreated: (m: ChangeMarker) => void }) {
	// null follows the clock until the operator picks a time.
	const [picked, setPicked] = useState<string | null>(null);
	const now = useNow(1_000);
	const [label, setLabel] = useState('');
	const [scope, setScope] = useState('system');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const pools = useMemo(() => [...new Set(drives.map(d => d.pool).filter((p): p is string => !!p))].sort(), [drives]);

	async function submit(e: React.FormEvent) {
		e.preventDefault();
		// Read the clock again: a background tab's ticks can be a minute old.
		const when = picked === null ? Math.floor(Date.now() / 60_000) * 60 : fromLocalInput(picked);
		if (when === null || label.trim() === '' || busy) return;
		setBusy(true);
		setError(null);
		try {
			const created = await api.createChangeMarker({ at: when, label: label.trim(), scope: parseScope(scope) });
			// Keep anything typed for the next marker while this one was saving.
			setLabel(l => (l === label ? '' : l));
			setPicked(p => (p === picked ? null : p));
			onCreated(created);
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setBusy(false);
		}
	}

	return (
		<form className="sw-cmk-form" onSubmit={submit} aria-label="Mark a change">
			<label className="sw-cmk-field">
				<span className="eyebrow">What changed</span>
				<input
					className="sw-input sw-cmk-input"
					value={label}
					maxLength={200}
					placeholder="e.g. Moved the app dataset to another pool"
					onChange={e => setLabel(e.target.value)}
				/>
			</label>
			<label className="sw-cmk-field">
				<span className="eyebrow">When</span>
				<input
					className="sw-input sw-cmk-input"
					type="datetime-local"
					value={picked ?? toLocalInput(now / 1000)}
					onChange={e => setPicked(e.target.value)}
				/>
			</label>
			<label className="sw-cmk-field">
				<span className="eyebrow">Affects</span>
				<select className="sw-input sw-cmk-input" value={scope} onChange={e => setScope(e.target.value)}>
					<option value="system">Whole system</option>
					{pools.map(p => (
						<option key={p} value={`pool:${p}`}>
							Pool {p}
						</option>
					))}
					{drives.map(d => (
						<option key={d.id} value={`drive:${d.id}`}>
							Drive {driveName(d)}
							{d.pool ? ` · ${d.pool}` : ''}
						</option>
					))}
				</select>
			</label>
			<div className="sw-cmk-actions">
				<Button type="submit" variant="primary" disabled={busy || label.trim() === ''}>
					Add marker
				</Button>
				{error && <ActionError className="sw-cmk-error">{error}</ActionError>}
			</div>
		</form>
	);
}
