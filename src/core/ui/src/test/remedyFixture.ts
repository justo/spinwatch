import type { RemedyVariant, RemedyView, ScriptHost } from '@spinwatch/shared';

// A served spin-down card's shape, trimmed: the server's goldens pin the real content.
const variant = (host: ScriptHost): RemedyVariant => ({
	host,
	artefacts: [
		{
			id: 'script',
			title: 'The script',
			kind: 'code',
			language: 'sh',
			content: '#!/bin/sh\nlogger -t spindown "ran"\n',
		},
		{
			id: 'install',
			title: '1. Save the script (System › Shell)',
			kind: 'code',
			language: 'sh',
			content: `sudo mkdir -p ${host.path.replace(/\/[^/]+$/, '')}\n`,
		},
		{
			id: 'init',
			title: '2. Run it at boot',
			kind: 'steps',
			steps: [
				{ text: 'Open System › Advanced Settings › Init/Shutdown Scripts and click Add.' },
				{ text: 'Command', value: `/bin/sh ${host.path}` },
				{ text: 'When', value: 'Post Init' },
				{ text: 'Timeout', value: '60' },
			],
		},
		{
			id: 'cron',
			title: '3. Run it every hour',
			kind: 'steps',
			steps: [{ text: 'Schedule: Hourly', value: '0 * * * *' }],
		},
	],
	undo: {
		id: 'undo',
		title: 'Remove the fix',
		kind: 'steps',
		steps: [
			{ text: 'Delete the cron job described “SpinWatch:truenas-spindown lets HDDs spin down (NAS-137887)”.' },
			{ text: 'Load the temperature driver again (or reboot)', value: 'sudo modprobe drivetemp' },
		],
	},
});

export function remedyFixture(p: Partial<RemedyView> = {}): RemedyView {
	return {
		id: 'truenas-spindown',
		title: 'Disable TrueNAS drivetemp polling',
		summary: 'TrueNAS 25.10 reads drive temperatures every few minutes; this keeps some HDDs awake.',
		offered: true,
		not_offered: null,
		evidence: [
			{
				kind: 'timer_reset',
				cause: null,
				disk_id: 4,
				disk: 'backup-1',
				pool: 'backup',
				model: 'MODEL-A',
				summary: 'Spinning with no platter I/O for 3h 51m, beyond the expected standby window for its 30 min timer.',
			},
		],
		changes: ['Unloads the drivetemp driver at boot and hourly.'],
		costs: [
			'No SATA disk temperatures or overheating alerts in TrueNAS.',
			'TrueNAS checks for SMART problems only on Sunday, 02:00–03:59. Your scheduled self-tests still run, but a failure isn’t reported until then.',
		],
		links: [{ label: 'NAS-137887 (upstream bug)', url: 'https://ixsystems.atlassian.net/browse/NAS-137887' }],
		version: { targets: ['25.10'], verified_in: 'TS-25.10.7', nas: '25.10.7', gate: 'targeted', note: null },
		status: {
			state: 'unknown',
			summary: 'SpinWatch does not detect yet whether this is in effect (#427).',
			facts: [],
			in_effect: null,
			confirmed: false,
		},
		diy: {
			intro: 'Save the script on a pool that never sleeps, then run it at boot and hourly.',
			variants: [
				variant({
					pool: 'fast',
					kind: 'ssd',
					reason: 'fast has no spinning drives.',
					path: '/mnt/fast/spinwatch/spindown.sh',
				}),
				variant({
					pool: 'pool2',
					kind: 'always_on',
					reason: 'Every drive in pool2 is Always On.',
					path: '/mnt/pool2/spinwatch/spindown.sh',
				}),
			],
		},
		managed: {
			available: false,
			reason: 'Needs a Full Admin TrueNAS API key, entered above.',
			key: { configured: false },
			platform_key_writes: false,
			recorded: null,
			can_undo: false,
		},
		...p,
	};
}
