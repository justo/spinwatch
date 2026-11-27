import type { Guidance } from '../types';

const ZFS = 'https://github.com/truenas/zfs/blob/TS-25.10.7';

export const zfsTxgSync: Guidance = {
	id: 'zfs-txg-sync',
	label: 'ZFS txg sync',
	category: 'system',
	expected: true,
	advice:
		'ZFS gathers writes into transaction groups and flushes each one to disk at least every 5 seconds ' +
		'(zfs_txg_timeout), or sooner once enough dirty data builds up. SpinWatch only records flushes that ' +
		'wrote to disk, so something changed this pool just before the wake — the flush is only how the change ' +
		'reached the disks. The change is a file write, or a ZFS administrative one that writes metadata alone: ' +
		'a snapshot, a property set, a dataset created or destroyed. When the flush matches a scheduled task, ' +
		'that task is the writer; otherwise look for ' +
		'what writes to the pool on its own: logs, a database, an app’s data, a client with a share open. Moving ' +
		'that writer to another pool is what lets these drives stay asleep; tuning the txg timeout only shifts ' +
		'when the flush lands.',
	sources: [`${ZFS}/module/zfs/txg.c#L116`, `${ZFS}/man/man4/zfs.4#L2350-L2352`, `${ZFS}/man/man4/zfs.4#L1338-L1340`],
};
