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
			title: '1. Save the script on the NAS (in System › Shell; the commands use sudo)',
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
				{ text: 'Timeout: the default 10 seconds is too short for the worst case', value: '60' },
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
		title: 'Undo',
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
		title: 'TrueNAS 25.10 spin-down workaround',
		summary: 'Two TrueNAS 25.10 middleware behaviours keep some HDDs from ever sleeping.',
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
		changes: ['Unloads the drivetemp kernel driver at boot and every hour.'],
		costs: ['No SATA disk temperatures in TrueNAS.', 'SMART health alerts only weekly.'],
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
			intro: 'Save the script on a pool that never sleeps, then add two TrueNAS entries that run it.',
			variants: [
				variant({
					pool: 'fast',
					kind: 'ssd',
					reason: 'SpinWatch sees no spinning drive in fast, so reading the script there should wake nothing.',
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
			reason: 'Needs a TrueNAS API key with the SYSTEM_CRON_WRITE role, entered below.',
			key: { configured: false },
			recorded: null,
			can_undo: false,
		},
		...p,
	};
}
