import type { Program } from '../../types';

export const snmpd: Program = {
	id: 'snmpd',
	label: 'SNMP monitoring service',
	displayName: 'snmpd',
	category: 'poller',
	expected: false,
	advice:
		'This daemon answers SNMP monitoring requests. Look in System → Services → SNMP and check the external monitoring system for recurring requests.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaletutorials/systemsettings/services/snmpservicescale/',
	signatures: [
		{
			id: 'service',
			process: 'snmpd',
			cgroupPath: '/system.slice/snmpd.service',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.7', 'TS-27.0.0-RC.1'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/plugins/service_/services/snmp.py#L9',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/service_/services/snmp.py#L9',
				'https://github.com/truenas/middleware/blob/TS-27.0.0-RC.1/src/middlewared/middlewared/plugins/service_/services/snmp.py#L9',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/etc_files/local/snmpd.conf.mako#L14',
			],
		},
		{
			id: 'agent',
			process: 'python3',
			cgroupPath: '/system.slice/snmp-agent.service',
			commandLine: /(?:^|\s)\/usr\/local\/bin\/snmp-agent\.py(?:\s|$)/,
			verifiedIn: ['TS-25.10.7'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/service_/services/snmp.py#L12-L16',
			],
		},
	],
	fixtures: {
		match: [
			{ process: 'snmpd', cgroupPath: '/system.slice/snmpd.service' },
			{
				process: 'python3',
				cgroupPath: '/system.slice/snmp-agent.service',
				commandLine: '/usr/local/bin/snmp-agent.py',
			},
		],
		noMatch: [
			{ process: 'snmpd', cgroupPath: '/system.slice/other.service' },
			{ process: 'helper', cgroupPath: '/system.slice/snmpd.service' },
			{ process: 'python3', cgroupPath: '/system.slice/snmp-agent.service', commandLine: 'python3 helper.py' },
			{ process: 'python3', cgroupPath: '/system.slice/other.service', commandLine: '/usr/local/bin/snmp-agent.py' },
		],
	},
};
