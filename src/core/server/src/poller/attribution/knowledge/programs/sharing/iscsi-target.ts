import type { Program } from '../../types';

export const iscsi: Program = {
	id: 'iscsi-target',
	label: 'iSCSI target',
	displayName: 'iSCSI target',
	category: 'system',
	expected: true,
	advice:
		'The iSCSI target serves block storage to remote initiators. Check connected initiators and which extents are backed by the active pool under Shares → Block (iSCSI).',
	docsUrl: 'https://www.truenas.com/docs/scale/27/systemsettings/services/iscsiservicesscreen/',
	signatures: [
		{
			id: 'scst-daemon',
			process: 'iscsi-scstd',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.7', 'TS-27.0.0-RC.1'],
			source: [
				'https://github.com/truenas/scst/blob/TS-25.04.2.6/iscsi-scst/usr/Makefile#L40',
				'https://github.com/truenas/scst/blob/TS-25.10.7/iscsi-scst/usr/Makefile#L40',
				'https://github.com/truenas/scst/blob/TS-27.0.0-RC.1/iscsi-scst/usr/Makefile#L40',
			],
		},
		{
			id: 'scst-worker',
			process: /^iscsi(?:rd|wr)\d+_\d+$/,
			commandLine: /^$/,
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.7', 'TS-27.0.0-RC.1'],
			source: [
				'https://github.com/truenas/scst/blob/TS-25.04.2.6/iscsi-scst/kernel/iscsi.c#L4130-L4132',
				'https://github.com/truenas/scst/blob/TS-25.10.7/iscsi-scst/kernel/iscsi.c#L4130-L4132',
				'https://github.com/truenas/scst/blob/TS-27.0.0-RC.1/iscsi-scst/kernel/iscsi.c#L4130-L4132',
			],
		},
		{
			id: 'lio-worker',
			process: ['iscsi_trx', 'iscsi_ttx', 'iscsi_np'],
			commandLine: /^$/,
			verifiedIn: ['TS-27.0.0-RC.1'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-27.0.0-RC.1/src/middlewared/middlewared/plugins/service_/services/iscsitarget.py#L19-L28',
				'https://github.com/truenas/linux/blob/TS-27.0.0-RC.1/include/target/iscsi/iscsi_target_core.h#L26-L27',
				'https://github.com/truenas/linux/blob/TS-27.0.0-RC.1/drivers/target/iscsi/iscsi_target.c#L374',
			],
		},
	],
	fixtures: {
		match: [
			{ process: 'iscsi-scstd' },
			{ process: 'iscsird0_0' },
			{ process: 'iscsiwr1_9' },
			{ process: 'iscsi_trx' },
			{ process: 'iscsi_ttx' },
			{ process: 'iscsi_np' },
		],
		noMatch: [
			{ process: 'iscsid' },
			{ process: 'iscsi-scst-adm' },
			{ process: 'iscsird0_0', commandLine: '/tmp/iscsird0_0' },
			{ process: 'kworker/u8:2' },
		],
	},
};
