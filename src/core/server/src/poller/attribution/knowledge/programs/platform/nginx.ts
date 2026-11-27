import type { Program } from '../../types';

export const nginx: Program = {
	id: 'nginx',
	label: 'TrueNAS web server (nginx)',
	displayName: 'nginx',
	category: 'system',
	expected: true,
	advice:
		'nginx serves the TrueNAS web interface and proxies API requests. Web requests can produce access and error log writes.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaleuireference/systemsettings/generalsettingsscreens/',
	signatures: [
		{
			id: 'service',
			process: 'nginx',
			cgroupPath: '/system.slice/nginx.service',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.7', 'TS-27.0.0-RC.1'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/etc_files/local/nginx/nginx.conf.mako#L214',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/etc_files/local/nginx/nginx.conf.mako#L132-L133',
				'https://github.com/truenas/middleware/blob/TS-27.0.0-RC.1/src/middlewared/middlewared/etc_files/local/nginx/nginx.conf.mako#L339',
			],
		},
	],
	fixtures: {
		match: [{ process: 'nginx', cgroupPath: '/system.slice/nginx.service' }],
		noMatch: [
			{ process: 'nginx', cgroupPath: '/system.slice/other.service' },
			{ process: 'helper', cgroupPath: '/system.slice/nginx.service' },
		],
	},
};
