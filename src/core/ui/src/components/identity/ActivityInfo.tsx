import { InfoPopover } from '../ui/InfoPopover';

const OPS = {
	read: { name: 'read activity', verb: 'reading', cached: true },
	write: { name: 'write activity', verb: 'writing', cached: false },
	both: { name: 'file activity', verb: 'reading and writing', cached: true },
};

export function ActivityInfo({ op }: { op: keyof typeof OPS }) {
	const { name, verb, cached } = OPS[op];
	return (
		<InfoPopover icon="(?)" label={`About ${name}`} dialogLabel={name} width={280}>
			<span>
				How long this process was seen {verb} files on a pool, in whole seconds; each pool counts separately. Several
				processes of the same program running at once count once. It's time, not data volume
				{cached ? ': reads served from the ZFS cache count too.' : '.'}
			</span>
		</InfoPopover>
	);
}
