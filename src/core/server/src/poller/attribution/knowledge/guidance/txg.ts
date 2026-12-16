import type { Guidance } from '../types';

const ZFS = 'https://github.com/truenas/zfs/blob/TS-25.10.7';

export const zfsTxgSync: Guidance = {
	id: 'zfs-txg-sync',
	label: 'ZFS txg sync',
	category: 'system',
	expected: true,
	advice:
		'ZFS batches writes and flushes them to disk every few seconds. Check the writers listed for this wake, ' +
		'then check any matching task in TrueNAS job history. Common sources include logs, databases and shared files. ' +
		'Moving frequent writes to another pool lets these drives stay asleep.',
	sources: [`${ZFS}/module/zfs/txg.c#L116`, `${ZFS}/man/man4/zfs.4#L2350-L2352`, `${ZFS}/man/man4/zfs.4#L1338-L1340`],
};

export const zfsMetadataSync: Guidance = {
	id: 'zfs-metadata-sync',
	label: 'ZFS metadata sync',
	category: 'system',
	expected: false,
	advice:
		'ZFS reported writes with zero dirty bytes at the start of this transaction group’s sync. A snapshot, ' +
		'a dataset or property change, or maintenance can produce this pattern. Check recent ZFS operations ' +
		'and scheduled task history on this pool to narrow down what triggered the flush.',
	sources: [`${ZFS}/module/zfs/spa_stats.c#L415`, `${ZFS}/module/zfs/dsl_synctask.c#L60-L85`],
};
