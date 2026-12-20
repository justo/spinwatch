import { useTrackConfig } from './TrackConfigContext';

export function ProcessLegend() {
	const { tracks } = useTrackConfig();
	if (!tracks.showProcessEvents) return null;
	return (
		<div className="dtp-process-legend" role="group" aria-label="Process activity legend">
			<span>
				<i style={{ background: 'var(--tier-pending)' }} />
				Resolving
			</span>
			<span>
				<i style={{ background: 'var(--accent-dim)' }} />
				No wake attributed
			</span>
			<span>
				<i style={{ background: 'var(--tier-wake-dim)' }} />
				Woke disk
			</span>
			<span>
				<i data-session="open" />
				Open session
			</span>
			<span>
				<i data-session="closed" />
				Closed session
			</span>
		</div>
	);
}
