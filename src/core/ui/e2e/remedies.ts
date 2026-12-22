// A served /api/remedies answer for the real-route specs. Lines as long as the
// real script's, so a phone width has something to overflow on.
export const SCRIPT = [
	'#!/bin/sh',
	'# Stop the 5-min temperature reads (no disk temps). Retried: it fails while a reader holds the sensor open.',
	'if timeout 30 midclt call alert.block_source SMART 4000 >/dev/null 2>&1; then',
	'  logger -t spindown "SMART alert source blocked for 4000s"',
	'fi',
	'',
].join('\n');

const variant = (pool: string, kind: string) => {
	const path = `/mnt/${pool}/spinwatch/spindown.sh`;
	return {
		host: { pool, kind, reason: `${pool} never sleeps.`, path },
		artefacts: [
			{ id: 'script', title: 'The script', kind: 'code', language: 'sh', content: SCRIPT },
			{
				id: 'init',
				title: '2. Run it at boot',
				kind: 'steps',
				steps: [
					{ text: 'Open System › Advanced Settings › Init/Shutdown Scripts and click Add.' },
					{ text: 'Command', value: `/bin/sh ${path}` },
					{ text: 'Timeout', value: '60' },
				],
			},
			{
				id: 'verify',
				title: '4. Run it once and check',
				kind: 'steps',
				steps: [
					{
						text: 'Should print “unloaded”',
						value: 'test -d /sys/module/drivetemp && echo loaded || echo unloaded',
					},
				],
			},
		],
		undo: {
			id: 'undo',
			title: 'Remove the fix',
			kind: 'steps',
			steps: [{ text: 'Load the temperature driver again (or reboot)', value: 'sudo modprobe drivetemp' }],
		},
	};
};

export const REMEDY = {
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
			model: 'MODEL-A-VERY-LONG-MODEL-STRING-0123456789',
			summary: 'Spinning with no platter I/O for 3h 51m, beyond the expected standby window for its 30 min timer.',
		},
	],
	changes: ['Unloads the drivetemp driver at boot and hourly.'],
	costs: [
		'No SATA disk temperatures or overheating alerts in TrueNAS.',
		'Opening Storage › Disks still wakes every HDD.',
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
		intro: 'Save the script on a pool that never sleeps.',
		variants: [variant('fast', 'ssd'), variant('pool2', 'always_on')],
	},
	managed: {
		available: false,
		reason: 'Needs a Full Admin TrueNAS API key, entered above.',
		key: { configured: false },
		platform_key_writes: false,
		recorded: null,
		can_undo: false,
	},
};

export const REMEDIES_ON = { enabled: true, remedies: [REMEDY] };
export const REMEDIES_OFF = { enabled: false, remedies: [] };
