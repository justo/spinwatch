import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RemedyArtefact, RemedyDiyPlan } from '@spinwatch/shared';
import type { TimerResetOutcome } from '../../inspection/timerReset';
import type { Evidence, HostPool, TimerResetEvidence, WakeCauseEvidence } from '../types';
import { versionGate } from '../version';
import { spindown, spindownApplies } from './index';
import { spindownStatus } from './status';
import { command, PLACEHOLDER_POOL, planSpindown } from './plan';
import { ENTRY_DESCRIPTION, SPINDOWN_SCRIPT, shQuote } from './script';

// The web shell is not root, so the install runs through sudo; the stubs run it
// as the test user and decide whether the pool reads as mounted.
function stubEnv(root: string, mounted: 0 | 1): Record<string, string> {
	const bin = join(root, '.bin');
	mkdirSync(bin);
	writeFileSync(join(bin, 'sudo'), '#!/bin/sh\nexec "$@"\n');
	writeFileSync(join(bin, 'mountpoint'), `#!/bin/sh\nexit ${mounted}\n`);
	chmodSync(join(bin, 'sudo'), 0o755);
	chmodSync(join(bin, 'mountpoint'), 0o755);
	return { ...process.env, PATH: `${bin}:${process.env.PATH}` } as Record<string, string>;
}

const TESTDATA = join(import.meta.dir, 'testdata');

// UPDATE_GOLDEN=1 rewrites the plan goldens; the script's reference copy is #424's and never regenerated.
function golden(name: string, actual: string) {
	const file = join(TESTDATA, name);
	if (process.env.UPDATE_GOLDEN === '1') writeFileSync(file, actual);
	expect(actual).toBe(readFileSync(file, 'utf8'));
}

function render(a: RemedyArtefact): string {
	const head = `==== ${a.id}: ${a.title} ====\n`;
	if (a.kind === 'code') return head + a.content;
	return head + a.steps.map((s, i) => `${i + 1}. ${s.text}${s.value === undefined ? '' : ` → ${s.value}`}\n`).join('');
}

function renderPlan(plan: RemedyDiyPlan): string {
	return [
		`intro: ${plan.intro}\n`,
		...plan.variants.flatMap(v => [
			`#### host ${v.host.kind} ${v.host.pool ?? '(none)'} at ${v.host.path}\n${v.host.reason}\n`,
			...v.artefacts.map(render),
			render(v.undo),
		]),
	].join('\n');
}

const VARIANTS: Record<string, HostPool[]> = {
	ssd: [{ pool: 'fast', kind: 'ssd' }],
	'always-on': [{ pool: 'pool2', kind: 'always_on' }],
	placeholder: [],
	'two-hosts': [
		{ pool: 'fast', kind: 'ssd' },
		{ pool: 'pool2', kind: 'always_on' },
	],
	quoted: [{ pool: "odd pool's", kind: 'ssd' }],
};

const base = { diskId: 1, disk: 'tank-1', pool: 'tank', model: 'HGST HDN726060ALE614', summary: '' };
const timer = (outcome: TimerResetOutcome, qualifyingSeconds: number | null = null): TimerResetEvidence => ({
	...base,
	kind: 'timer_reset',
	outcome,
	qualifyingSeconds,
});
const cause = (c: string, count = 3): WakeCauseEvidence => ({
	...base,
	kind: 'wake_cause',
	cause: c,
	count,
	lastAt: 1,
});

describe('the script', () => {
	test('is #424’s script byte for byte', () => {
		expect(SPINDOWN_SCRIPT).toBe(readFileSync(join(TESTDATA, 'spindown.sh.golden'), 'utf8'));
	});

	test('parses as POSIX sh', () => {
		const dir = mkdtempSync(join(tmpdir(), 'spindown-'));
		try {
			writeFileSync(join(dir, 's.sh'), SPINDOWN_SCRIPT);
			const r = Bun.spawnSync(['sh', '-n', join(dir, 's.sh')]);
			expect(r.stderr.toString()).toBe('');
			expect(r.exitCode).toBe(0);
		} finally {
			rmSync(dir, { recursive: true });
		}
	});

	test('takes no arguments and names its log tag', () => {
		expect(SPINDOWN_SCRIPT).not.toMatch(/\$[1-9@*]/);
		expect(SPINDOWN_SCRIPT).toContain('logger -t spindown');
	});
});

describe('plan', () => {
	for (const [name, hostPools] of Object.entries(VARIANTS)) {
		test(`renders every artefact for the ${name} variant`, () => {
			golden(`plan-${name}.golden`, renderPlan(planSpindown({ hostPools })));
		});
	}

	test('offers one variant per host pool, in the order given', () => {
		const plan = planSpindown({ hostPools: VARIANTS['two-hosts']! });
		expect(plan.variants.map(v => [v.host.pool, v.host.kind, v.host.path])).toEqual([
			['fast', 'ssd', '/mnt/fast/spinwatch/spindown.sh'],
			['pool2', 'always_on', '/mnt/pool2/spinwatch/spindown.sh'],
		]);
	});

	test('with no pool known to stay awake, names a placeholder and says why', () => {
		const [v] = planSpindown({ hostPools: [] }).variants;
		expect(v!.host).toMatchObject({ pool: null, kind: 'placeholder' });
		expect(v!.host.path).toBe(`/mnt/${PLACEHOLDER_POOL}/spinwatch/spindown.sh`);
		expect(v!.host.reason).toContain('not the HDD pool');
	});

	test('every variant carries the verbatim script, both entries, a check and an undo', () => {
		for (const hostPools of Object.values(VARIANTS)) {
			for (const v of planSpindown({ hostPools }).variants) {
				expect(v.artefacts.map(a => a.id)).toEqual(['script', 'install', 'init', 'cron', 'verify']);
				const script = v.artefacts[0]!;
				expect(script.kind === 'code' && script.content).toBe(SPINDOWN_SCRIPT);
				expect(v.undo.id).toBe('undo');
			}
		}
	});

	test('the init entry runs at Post Init with a 60s timeout, and cron runs hourly as root with output hidden', () => {
		const v = planSpindown({ hostPools: VARIANTS.ssd! }).variants[0]!;
		const steps = (id: string) => {
			const a = v.artefacts.find(x => x.id === id)!;
			if (a.kind !== 'steps') throw new Error(`${id} is not a step list`);
			return new Map(a.steps.filter(s => s.value !== undefined).map(s => [s.text.split(':')[0]!, s.value]));
		};
		const init = steps('init');
		expect(init.get('Type')).toBe('Command');
		expect(init.get('When')).toBe('Post Init');
		expect(init.get('Timeout')).toBe('60');
		expect(init.get('Command')).toBe('/bin/sh /mnt/fast/spinwatch/spindown.sh');
		expect(init.get('Description')).toBe(ENTRY_DESCRIPTION);
		const cron = steps('cron');
		expect(cron.get('Schedule')).toBe('0 * * * *');
		expect(cron.get('Run As User')).toBe('root');
		expect(cron.get('Hide Standard Output')).toBe('checked');
		expect(cron.get('Hide Standard Error')).toBe('checked');
		expect(cron.get('Command')).toBe(init.get('Command'));
	});

	test('the undo deletes both entries and reloads the temperature driver', () => {
		const undo = planSpindown({ hostPools: VARIANTS.ssd! }).variants[0]!.undo;
		if (undo.kind !== 'steps') throw new Error('undo is not a step list');
		const text = undo.steps.map(s => `${s.text} ${s.value ?? ''}`).join('\n');
		expect(text).toContain('Delete the Init/Shutdown script');
		expect(text).toContain('Delete the cron job');
		expect(text).toContain('modprobe drivetemp');
	});

	for (const pool of ['fast', "odd pool's"]) {
		test(`the install command writes the script byte for byte, executable (${pool})`, () => {
			const root = mkdtempSync(join(tmpdir(), 'spindown-mnt-'));
			try {
				const v = planSpindown({ hostPools: [{ pool, kind: 'ssd' }], mountRoot: root }).variants[0]!;
				const install = v.artefacts.find(a => a.id === 'install')!;
				if (install.kind !== 'code') throw new Error('install is not code');
				const r = Bun.spawnSync(['sh', '-c', install.content], { env: stubEnv(root, 0) });
				expect(r.stderr.toString()).toBe('');
				expect(r.exitCode).toBe(0);
				expect(readFileSync(v.host.path, 'utf8')).toBe(SPINDOWN_SCRIPT);
				expect(statSync(v.host.path).mode & 0o777).toBe(0o755);
				expect(command(v.host)).toBe(`/bin/sh ${pool === 'fast' ? v.host.path : shQuote(v.host.path)}`);
			} finally {
				rmSync(root, { recursive: true });
			}
		});
	}

	test('the install command writes nothing when the pool is not mounted', () => {
		const root = mkdtempSync(join(tmpdir(), 'spindown-mnt-'));
		try {
			const v = planSpindown({ hostPools: [], mountRoot: root }).variants[0]!;
			const install = v.artefacts.find(a => a.id === 'install')!;
			if (install.kind !== 'code') throw new Error('install is not code');
			const r = Bun.spawnSync(['sh', '-c', install.content], { env: stubEnv(root, 1) });
			expect(r.exitCode).toBe(0);
			expect(r.stdout.toString()).toContain('is not mounted; nothing was written.');
			expect(existsSync(v.host.path)).toBe(false);
		} finally {
			rmSync(root, { recursive: true });
		}
	});

	test('every root command the operator types says sudo', () => {
		const v = planSpindown({ hostPools: VARIANTS.ssd! }).variants[0]!;
		const install = v.artefacts.find(a => a.id === 'install')!;
		if (install.kind !== 'code') throw new Error('install is not code');
		for (const verb of ['mkdir', 'tee', 'chmod']) expect(install.content).toContain(`sudo ${verb} `);
		const verify = v.artefacts.find(a => a.id === 'verify')!;
		if (verify.kind !== 'steps') throw new Error('verify is not steps');
		expect(verify.steps.map(s => s.value)).toContain(`sudo ${command(v.host)}`);
		expect(verify.steps.map(s => s.value)).toContain('sudo journalctl -t spindown');
		if (v.undo.kind !== 'steps') throw new Error('undo is not steps');
		expect(v.undo.steps.map(s => s.value)).toContain('sudo modprobe drivetemp');
	});

	test('shQuote survives a single quote', () => {
		const r = Bun.spawnSync(['sh', '-c', `printf %s ${shQuote("a'b c")}`]);
		expect(r.stdout.toString()).toBe("a'b c");
	});
});

describe('applies', () => {
	const cases: [string, Evidence[], number][] = [
		['nothing observed', [], 0],
		['a #409 flag', [timer('raises', 7200)], 1],
		['a stretch past the bar measured before the probe stopped recording', [timer('not_recording', 7200)], 1],
		['a paused rule with no stretch past the bar', [timer('not_recording', null)], 0],
		['a model that tolerates the reads and slept on time', [timer('slept')], 0],
		['a drive whose quiet stretches I/O explains', [timer('io_explains')], 0],
		['a stretch with a gap in it', [timer('unresolved')], 0],
		['Always On', [timer('always_on')], 0],
		['no standby timer', [timer('no_standby')], 0],
		['a drive with no power state', [timer('unsupported')], 0],
		['HDD Standby just changed', [timer('standby_changed')], 0],
		['no platter data', [timer('no_platter')], 0],
		['#404 naming the temperature read', [cause('temperature_read')], 1],
		['#404 naming the SMART alert', [cause('smart_alert')], 1],
		['#404 naming another cause', [cause('rsync')], 0],
		['#404 with no events', [cause('temperature_read', 0)], 0],
		['one flagged drive among tolerant peers', [timer('slept'), timer('raises', 4000), timer('io_explains')], 1],
	];
	for (const [name, evidence, n] of cases) {
		test(`${n > 0 ? 'offers' : 'does not offer'} on ${name}`, () => {
			expect(spindownApplies(evidence)).toHaveLength(n);
			expect(spindown.applies(evidence)).toEqual(spindownApplies(evidence));
		});
	}

	test('every timer-reset outcome is decided, so a new one cannot slip in unclassified', () => {
		const outcomes: TimerResetOutcome[] = [
			'raises',
			'always_on',
			'no_standby',
			'unsupported',
			'not_recording',
			'standby_changed',
			'no_platter',
			'unresolved',
			'slept',
			'io_explains',
		];
		const covered = new Set(cases.flatMap(([, ev]) => ev.flatMap(e => (e.kind === 'timer_reset' ? [e.outcome] : []))));
		expect([...covered].sort()).toEqual([...outcomes].sort());
	});
});

describe('definition', () => {
	test('targets 25.10 and 27, verified at TS-25.10.7 and TS-27.0.0', () => {
		expect(spindown.targets).toEqual([
			{ release: '25.10', verifiedIn: 'TS-25.10.7' },
			{ release: '27.0', verifiedIn: 'TS-27.0.0' },
		]);
	});

	test('27 point releases are targeted; 25.04 is not', () => {
		for (const v of ['27.0.0', '27.0.1', 'TS-27.0.0']) expect(versionGate(spindown.targets, v)).toBe('targeted');
		expect(versionGate(spindown.targets, '25.04.2.6')).toBe('untargeted');
	});

	test('states the three costs #424 lists and links NAS-137887', () => {
		expect(spindown.costs.join('\n')).toMatch(/temperatures/);
		expect(spindown.costs.join('\n')).toMatch(/only on Sunday/);
		expect(spindown.costs.join('\n')).toMatch(/Storage › Disks/);
		expect(spindown.links.map(l => l.url)).toContain('https://ixsystems.atlassian.net/browse/NAS-137887');
	});

	test('status is the pure spindownStatus', () => {
		expect(spindown.status).toBe(spindownStatus);
	});
});
