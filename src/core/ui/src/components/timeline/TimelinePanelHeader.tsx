import { vdevSeverity } from '@spinwatch/shared';
import type { TimelinePowerState } from '@spinwatch/shared';
import { paletteFor, isAwake } from './tracks/powerStatePalette';
import { StatusStat } from './panelChrome';

export interface TimelinePanelHeaderProps {
	dev: string;
	pool: string;
	model: string | null;
	size: string | null;
	currentState: TimelinePowerState;
	asleepPct: number | null;
	/** Null when the window's wakes are not known. */
	wakes: number | null;
	vdevState?: string | null;
}

// Presentational panel header: status dot, device, pool chip, model · size, and
// the asleep% / wakes / status stats. Pure props — the panel computes the stats.
export function TimelinePanelHeader({
	dev,
	pool,
	model,
	size,
	currentState,
	asleepPct,
	wakes,
	vdevState = null,
}: TimelinePanelHeaderProps) {
	const awake = isAwake(currentState);
	const severity = vdevSeverity(vdevState);
	return (
		<div
			style={{
				padding: '9px 14px 8px',
				borderBottom: '1px solid var(--ink-3)',
				background: 'var(--ink-0)',
			}}
		>
			<div style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap' }}>
				<span
					style={{
						width: 8,
						height: 8,
						borderRadius: '50%',
						flexShrink: 0,
						background: paletteFor(currentState, severity).text,
						boxShadow: awake ? '0 0 6px var(--accent)' : 'none',
						animation: awake ? 'dtp-pulse 1.6s ease-in-out infinite' : 'none',
					}}
				/>
				<span style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-0)' }}>{dev}</span>
				<span className="dtp-poolchip">{pool}</span>
				{(model || size) && (
					<span style={{ fontSize: 10, color: 'var(--fg-3)', letterSpacing: '0.02em' }}>
						{[model, size].filter(Boolean).join(' · ')}
					</span>
				)}
				<div className="dtp-stats">
					<span style={{ fontSize: 10, color: 'var(--fg-3)' }}>
						asleep <b style={{ color: 'var(--fg-1)', fontWeight: 600 }}>{asleepPct === null ? '—' : `${asleepPct}%`}</b>
					</span>
					<span style={{ fontSize: 10, color: 'var(--fg-3)' }} title="Spin-ups from sleep in the visible window">
						wakes{' '}
						<b style={{ color: (wakes ?? 0) > 10 ? 'var(--warn)' : 'var(--fg-1)', fontWeight: 600 }}>{wakes ?? '—'}</b>
					</span>
					<StatusStat state={currentState} />
				</div>
			</div>
		</div>
	);
}
