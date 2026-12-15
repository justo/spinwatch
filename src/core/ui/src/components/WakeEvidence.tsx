import type { DriveIoProcess } from '@spinwatch/shared';
import { InfoPopover } from './ui/InfoPopover';

type Counts = Pick<DriveIoProcess, 'wakes' | 'read_misses' | 'likely_writers' | 'txg_contributors'>;

export function WakeEvidence({ name, counts }: { name: string; counts: Counts }) {
	const { wakes, read_misses, likely_writers, txg_contributors } = counts;
	const total = wakes.toLocaleString();
	if (!read_misses && !likely_writers && !txg_contributors) return <>{total}</>;
	return (
		<InfoPopover
			label={`Wake evidence for ${name}, ${total} ${wakes === 1 ? 'wake' : 'wakes'}`}
			dialogLabel="Wake evidence"
			width={260}
			color="inherit"
			icon={
				<span style={{ textDecoration: 'underline dotted', textUnderlineOffset: 3, paddingBlock: 3 }}>{total}</span>
			}
		>
			<strong style={{ overflowWrap: 'anywhere' }}>
				{name} · {total} {wakes === 1 ? 'wake' : 'wakes'}
			</strong>
			<div className="sw-tnum">
				<div>
					{read_misses} {read_misses === 1 ? 'read miss' : 'read misses'}
				</div>
				<div>
					{likely_writers} likely writer {likely_writers === 1 ? 'match' : 'matches'}
				</div>
				<div>
					{txg_contributors} verified TXG {txg_contributors === 1 ? 'contribution' : 'contributions'}
				</div>
			</div>
			<div className="sw-fg-3">Each wake counts once, under its primary attribution.</div>
		</InfoPopover>
	);
}
