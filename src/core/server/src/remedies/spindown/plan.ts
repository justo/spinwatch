import type { RemedyArtefact, RemedyDiyPlan, RemedyVariant, ScriptHost } from '@spinwatch/shared';
import type { HostPool, RemedyContext } from '../types';
import { ENTRY_DESCRIPTION, SCRIPT_DIR, SCRIPT_NAME, SPINDOWN_SCRIPT, shQuote } from './script';

const DEFAULT_MOUNT_ROOT = '/mnt';
export const PLACEHOLDER_POOL = 'YOUR-SSD-POOL';
const HEREDOC = 'SPINWATCH_EOF';

// Pool names are restricted by ZFS, so quoting is only a guard against a path
// SpinWatch did not expect; a plain path stays readable in the copy.
const arg = (s: string) => (/^[A-Za-z0-9_./:-]+$/.test(s) ? s : shQuote(s));

const HOST_REASON: Record<HostPool['kind'], (pool: string) => string> = {
	ssd: pool => `SpinWatch sees no spinning drive in ${pool}, so reading the script there should wake nothing.`,
	always_on: pool => `Every drive in ${pool} has HDD Standby set to Always On, so it never sleeps.`,
};

function hostFor(context: RemedyContext, pool: HostPool | null): ScriptHost {
	const root = context.mountRoot ?? DEFAULT_MOUNT_ROOT;
	const name = pool?.pool ?? PLACEHOLDER_POOL;
	return {
		pool: pool?.pool ?? null,
		kind: pool?.kind ?? 'placeholder',
		reason: pool
			? HOST_REASON[pool.kind](pool.pool)
			: `SpinWatch knows no pool that never sleeps. Replace ${PLACEHOLDER_POOL} with an SSD pool: never the HDD pool this is meant to let sleep, since reading the script would wake it.`,
		path: `${root}/${name}/${SCRIPT_DIR}/${SCRIPT_NAME}`,
	};
}

export function command(host: ScriptHost): string {
	return `/bin/sh ${arg(host.path)}`;
}

// The 25.10 web shell runs as the admin user, so every command that needs root says sudo.
// Checking the mount first keeps an unedited placeholder or a locked pool from
// writing under the root filesystem's /mnt.
function install(host: ScriptHost): RemedyArtefact {
	const dir = host.path.slice(0, host.path.lastIndexOf('/'));
	const mount = dir.slice(0, dir.lastIndexOf('/'));
	const content = [
		`if mountpoint -q ${arg(mount)}; then`,
		`sudo mkdir -p ${arg(dir)}`,
		`sudo tee ${arg(host.path)} >/dev/null <<'${HEREDOC}'`,
		SPINDOWN_SCRIPT + HEREDOC,
		`sudo chmod 755 ${arg(host.path)}`,
		'else',
		`echo ${shQuote(`${mount} is not mounted; nothing was written.`)}`,
		'fi',
		'',
	].join('\n');
	return {
		id: 'install',
		title: '1. Save the script on the NAS (in System › Shell; the commands use sudo)',
		kind: 'code',
		language: 'sh',
		content,
	};
}

function initSteps(host: ScriptHost): RemedyArtefact {
	return {
		id: 'init',
		title: '2. Run it at boot',
		kind: 'steps',
		steps: [
			{ text: 'Open System › Advanced Settings › Init/Shutdown Scripts and click Add.' },
			{ text: 'Description', value: ENTRY_DESCRIPTION },
			{ text: 'Type', value: 'Command' },
			{ text: 'Command', value: command(host) },
			{ text: 'When', value: 'Post Init' },
			{ text: 'Enabled', value: 'checked' },
			{ text: 'Timeout: the default 10 seconds is too short for the worst case', value: '60' },
			{ text: 'Save.' },
		],
	};
}

function cronSteps(host: ScriptHost): RemedyArtefact {
	return {
		id: 'cron',
		title: '3. Run it every hour',
		kind: 'steps',
		steps: [
			{ text: 'Open System › Advanced Settings › Cron Jobs and click Add.' },
			{ text: 'Description', value: ENTRY_DESCRIPTION },
			{ text: 'Command', value: command(host) },
			{ text: 'Run As User', value: 'root' },
			{ text: 'Schedule: Hourly', value: '0 * * * *' },
			{ text: 'Hide Standard Output', value: 'checked' },
			{ text: 'Hide Standard Error', value: 'checked' },
			{ text: 'Enabled', value: 'checked' },
			{ text: 'Save.' },
		],
	};
}

function verifySteps(host: ScriptHost): RemedyArtefact {
	return {
		id: 'verify',
		title: '4. Run it once now and check it worked',
		kind: 'steps',
		steps: [
			{ text: 'Run it now rather than waiting for the hour', value: `sudo ${command(host)}` },
			{ text: 'Each run logs what it did', value: 'sudo journalctl -t spindown' },
			{
				text: 'The temperature driver should be gone: this prints “unloaded”',
				value: 'test -d /sys/module/drivetemp && echo loaded || echo unloaded',
			},
		],
	};
}

function undo(host: ScriptHost): RemedyArtefact {
	return {
		id: 'undo',
		title: 'Undo',
		kind: 'steps',
		steps: [
			{ text: 'Removing SpinWatch does not remove this fix. Do these steps first if you are uninstalling it.' },
			{ text: `Delete the Init/Shutdown script described “${ENTRY_DESCRIPTION}”.` },
			{ text: `Delete the cron job described “${ENTRY_DESCRIPTION}”.` },
			{ text: 'Load the temperature driver again (or reboot)', value: 'sudo modprobe drivetemp' },
			{ text: 'Remove the script file', value: `sudo rm ${arg(host.path)}` },
			{ text: 'The SMART alert block lapses by itself within about 67 minutes; nothing to undo there.' },
		],
	};
}

function variant(host: ScriptHost): RemedyVariant {
	return {
		host,
		artefacts: [
			{ id: 'script', title: 'The script', kind: 'code', language: 'sh', content: SPINDOWN_SCRIPT },
			install(host),
			initSteps(host),
			cronSteps(host),
			verifySteps(host),
		],
		undo: undo(host),
	};
}

// One variant per pool that never sleeps, so the operator picks where the script
// lives; with none known, one variant whose path names the placeholder.
export function planSpindown(context: RemedyContext): RemedyDiyPlan {
	const hosts =
		context.hostPools.length > 0 ? context.hostPools.map(p => hostFor(context, p)) : [hostFor(context, null)];
	return {
		intro:
			'Save the script on a pool that never sleeps, then add two TrueNAS entries that run it: one at boot, one hourly. It takes no arguments.',
		variants: hosts.map(variant),
	};
}
