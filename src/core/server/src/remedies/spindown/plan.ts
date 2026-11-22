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
	ssd: pool => `${pool} has no spinning drives.`,
	always_on: pool => `${pool} is set to Always On.`,
};

function hostFor(context: RemedyContext, pool: HostPool | null): ScriptHost {
	const root = context.mountRoot ?? DEFAULT_MOUNT_ROOT;
	const name = pool?.pool ?? PLACEHOLDER_POOL;
	return {
		pool: pool?.pool ?? null,
		kind: pool?.kind ?? 'placeholder',
		reason: pool
			? HOST_REASON[pool.kind](pool.pool)
			: `Replace ${PLACEHOLDER_POOL} with an SSD pool, not the HDD pool you want asleep.`,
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
		title: '1. Save the script (System › Shell)',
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
			{ text: 'Timeout', value: '60' },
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
		title: '4. Run it once and check',
		kind: 'steps',
		steps: [
			{ text: 'Run it', value: `sudo ${command(host)}` },
			{ text: 'Its log', value: 'sudo journalctl -t spindown' },
			{ text: 'Should print “unloaded”', value: 'test -d /sys/module/drivetemp && echo loaded || echo unloaded' },
		],
	};
}

function undo(host: ScriptHost): RemedyArtefact {
	return {
		id: 'undo',
		title: 'Remove the fix',
		kind: 'steps',
		steps: [
			{ text: `Delete the Init/Shutdown script described “${ENTRY_DESCRIPTION}”.` },
			{ text: `Delete the cron job described “${ENTRY_DESCRIPTION}”.` },
			{ text: 'Load the temperature driver again (or reboot)', value: 'sudo modprobe drivetemp' },
			{ text: 'Remove the script file', value: `sudo rm ${arg(host.path)}` },
			{ text: 'The SMART alert pause ends on its own within about 67 minutes.' },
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
		intro: 'Save the script on a pool that never sleeps, then run it at boot and hourly.',
		variants: hosts.map(variant),
	};
}
