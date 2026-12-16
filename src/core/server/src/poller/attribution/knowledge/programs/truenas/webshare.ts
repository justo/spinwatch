// WebShare — 27's browser file manager. The per-session `truenas-file-manager` worker
// (comm `truenas-file-ma`) does the file I/O. No rig could open a session (27.0.0 needs
// TrueNAS Connect), so which cgroup auth spawns it into is unseen and its signature leans on argv.

import type { Program } from '../../types';

export const webshare: Program = {
	id: 'truenas-webshare',
	label: 'TrueNAS WebShare',
	displayName: 'webshare',
	category: 'client',
	expected: true,
	advice:
		'Someone is using WebShare, TrueNAS’ browser file manager, to browse, upload or download ' +
		'files on a share. Each signed-in session runs its own worker, so several at once means ' +
		'several sessions. This is ordinary file serving: the drives woke because a person, or a ' +
		'browser tab left open on a folder, asked for data.',
	sources: [
		'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/plugins/service_/services/webshare.py#L13',
		'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/etc_files/webshare/config.json.py',
	],
	signatures: [
		{
			id: 'file-manager-argv',
			process: 'truenas-file-ma',
			commandLine: /\btruenas-file-manager\b/,
			verifiedIn: ['TS-27.0.0-RC.1', 'TS-27.0.0'],
		},
		{
			id: 'cgroup-anchor',
			cgroupPath: '/system.slice/truenas-webshare-auth.service',
			process: ['truenas-webshar', 'truenas-file-ma'],
			verifiedIn: ['TS-27.0.0-RC.1', 'TS-27.0.0'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/plugins/service_/services/webshare.py#L13',
			],
		},
	],
	fixtures: {
		match: [
			{
				process: 'truenas-file-ma',
				commandLine: '/usr/bin/truenas-file-manager -config /etc/webshare/config.json -socket /run/webshare/s1.sock',
			},
			{ process: 'truenas-file-ma', commandLine: '', cgroupPath: '/system.slice/truenas-webshare-auth.service' },
			{
				process: 'truenas-webshar',
				commandLine: '/usr/bin/truenas-webshare-auth -config /etc/webshare-auth/config.json',
				cgroupPath: '/system.slice/truenas-webshare-auth.service',
			},
		],
		noMatch: [
			{ process: 'truenas-file-ma' },
			{ process: 'truenas-webshar' },
			{
				process: 'caddy',
				commandLine: '/usr/lib/truenas-file-manager/bin/caddy run --config /run/webshare-auth-caddy/caddy.json',
			},
			{ process: 'smbd', cgroupPath: '/system.slice/truenas-webshare-auth.service' },
			// 27.0.0's MCP sidecar truncates to the auth daemon's comm but runs in its own unit.
			{
				process: 'truenas-webshar',
				commandLine: '/usr/bin/truenas-webshare-mcp --socket /run/webshare-mcp/mcp.sock',
				cgroupPath: '/system.slice/truenas-webshare-mcp.service',
			},
		],
	},
};
