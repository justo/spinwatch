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
		'carried data, so something wrote to this pool just before the wake — the flush is only how the write ' +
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
		'This flush wrote to disk but carried no file data: ZFS counts dirty data only for file writes, and an ' +
		'administrative change is applied as a sync task in the same transaction group without it. Something ' +
		'changed the pool’s configuration just before the wake: a property set, a dataset created or destroyed, ' +
		'a snapshot SpinWatch did not see. Moving file writers elsewhere will not stop it. Look for what manages ' +
		'the pool: a scheduled task, a script calling zfs, or a TrueNAS service changing a dataset’s settings.',
	sources: [`${ZFS}/module/zfs/spa_stats.c#L415`, `${ZFS}/module/zfs/dsl_synctask.c#L60-L85`],
};
