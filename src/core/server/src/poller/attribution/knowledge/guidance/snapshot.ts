// One entry per snapshot operation the probe reports (#338); `causes/snapshot.ts`
// maps an operation to its id.

import type { Guidance } from '../types';

const ZFS = 'https://github.com/truenas/zfs/blob/TS-25.10.7';
const ZETTAREPL = 'https://github.com/truenas/zettarepl/blob/TS-25.10.7/zettarepl';
const MW_API = 'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/api/v25_10_0';
const WEBUI_TASKS = 'https://github.com/truenas/webui/blob/TS-25.10.7/src/app/pages/data-protection/snapshot-task';

export const zfsSnapshot: Guidance = {
	id: 'zfs-snapshot',
	label: 'ZFS snapshot',
	category: 'backup',
	expected: true,
	advice:
		'A snapshot is committed in a ZFS transaction group, so taking one writes to every drive in the pool even ' +
		'when nothing in the dataset changed. A periodic snapshot task therefore wakes its pool every time it ' +
		'runs, however little data there is. Its schedule is on the task under Data Protection → Periodic ' +
		'Snapshot Tasks: running less often, or limiting the Begin/End window to hours the drives are already ' +
		'awake, is what saves sleep. Turning off Allow Taking Empty Snapshots does not: the snapshot is still ' +
		'taken, then destroyed if nothing was written, which is a second write.',
	sources: [
		`${ZFS}/module/zfs/dsl_dataset.c#L1989`,
		`${ZETTAREPL}/zettarepl.py#L174`,
		`${ZETTAREPL}/zettarepl.py#L189-L192`,
		`${MW_API}/pool_snapshottask.py#L21-L24`,
		`${WEBUI_TASKS}/snapshot-task-card/snapshot-task-card.component.html#L9`,
		`${WEBUI_TASKS}/snapshot-task-form/snapshot-task-form.component.html#L67`,
	],
};

export const zfsSnapshotDestroy: Guidance = {
	id: 'zfs-snapshot-destroy',
	label: 'ZFS snapshot destroy',
	category: 'backup',
	expected: true,
	advice:
		'Snapshots were destroyed, which writes to the pool like any other change. Right after a periodic ' +
		'snapshot task runs, this is the task cleaning up: it removes snapshots older than the task’s Snapshot ' +
		'Lifetime, and, with Allow Taking Empty Snapshots off, the snapshot it just took when nothing had changed. ' +
		'It rides on the task’s own run, so it costs no extra wake there. At any other time, someone or something ' +
		'deleted snapshots by hand or through the API.',
	sources: [
		`${ZETTAREPL}/zettarepl.py#L189-L192`,
		`${ZETTAREPL}/zettarepl.py#L222`,
		`${ZETTAREPL}/snapshot/empty.py#L17-L52`,
		`${MW_API}/pool_snapshottask.py#L34-L36`,
		`${MW_API}/pool_snapshottask.py#L44`,
		`${WEBUI_TASKS}/snapshot-task-form/snapshot-task-form.component.html#L86`,
	],
};
