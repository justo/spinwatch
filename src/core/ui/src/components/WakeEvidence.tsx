import type { DriveIoProcess } from '@spinwatch/shared';
import { InfoPopover } from './ui/InfoPopover';

type Counts = Pick<DriveIoProcess, 'wakes' | 'read_misses' | 'likely_writers' | 'txg_contributors'>;

export function WakeEvidence({ name, counts }: { name: string; counts: Counts }) {
	const { wakes, read_misses, likely_writers, txg_contributors } = counts;
	const writes = likely_writers + txg_contributors;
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
				{read_misses > 0 && (
					<div>
						{read_misses.toLocaleString()} read {read_misses === 1 ? 'wake' : 'wakes'}
					</div>
				)}
				{writes > 0 && (
					<div>
						{writes.toLocaleString()} write {writes === 1 ? 'wake' : 'wakes'}
					</div>
				)}
				{txg_contributors > 0 && (
					<div className="sw-fg-3">
						Enhanced tracing matched {txg_contributors.toLocaleString()} of {writes.toLocaleString()} to a ZFS flush.
					</div>
				)}
			</div>
		</InfoPopover>
	);
}
