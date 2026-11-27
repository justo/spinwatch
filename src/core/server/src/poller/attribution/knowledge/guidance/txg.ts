import type { Guidance } from '../types';

const ZFS = 'https://github.com/truenas/zfs/blob/TS-25.10.7';

export const zfsTxgSync: Guidance = {
	id: 'zfs-txg-sync',
	label: 'ZFS txg sync',
	category: 'system',
	expected: true,
	advice:
		'ZFS gathers writes into transaction groups and flushes each one to disk at least every 5 seconds ' +
		'(zfs_txg_timeout), or sooner once enough dirty data builds up. This flush carried dirty data, ' +
		'so something wrote to this pool just before the wake — the flush is only how the write ' +
		'reached the disks. When the flush matches a scheduled task, that task is the writer; otherwise look for ' +
		'what writes to the pool on its own: logs, a database, an app’s data, a client with a share open. Moving ' +
		'that writer to another pool is what lets these drives stay asleep; tuning the txg timeout only shifts ' +
		'when the flush lands.',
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
