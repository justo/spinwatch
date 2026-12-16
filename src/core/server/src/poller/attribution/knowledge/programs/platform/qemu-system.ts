import type { Program } from '../../types';

export const qemu: Program = {
	id: 'qemu-system',
	label: 'QEMU virtual machine',
	category: 'system',
	expected: true,
	advice:
		'QEMU runs virtual machines. A guest can access its virtual disks even when nobody is logged in. Check which VMs are running and where their disks are stored.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaletutorials/virtualmachines/',
	signatures: [
		{
			id: 'comm',
			process: 'qemu-system-x86',
			verifiedIn: ['TS-25.10.7', 'TS-27.0.0-RC.1', 'TS-27.0.0'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/vm/supervisor/domain_xml.py#L70',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/vm/devices/storage_devices.py#L90',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/vm/devices/storage_devices.py#L124',
			],
		},
	],
	fixtures: {
		match: [{ process: 'qemu-system-x86' }],
		noMatch: [{ process: 'qemu-system-x86-helper' }],
	},
};
