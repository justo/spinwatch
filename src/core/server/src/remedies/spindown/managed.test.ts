import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MANAGED_CRON_COMMAND, MANAGED_INIT_COMMAND, managedSpindown } from '@spinwatch/shared';

function run(
	command: string,
	options: { clock?: string; fails?: number; blockFails?: boolean; clockFails?: boolean; unloaded?: boolean } = {},
) {
	const dir = mkdtempSync(join(tmpdir(), 'sw-managed-'));
	const driver = join(dir, 'drivetemp');
	if (!options.unloaded) mkdirSync(driver);
	const tries = join(dir, 'tries');
	const blocks = join(dir, 'blocks');
	const executable = (name: string, body: string) =>
		writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	executable(
		'modprobe',
		'n=$(cat "$TRIES" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$TRIES"; [ "$n" -le "$FAILS" ] && exit 1; rmdir "$DRIVER"',
	);
	executable('midclt', 'echo "$*" >> "$BLOCKS"; exit "$BLOCK_FAILS"');
	executable('date', '[ "$CLOCK_FAILS" = 1 ] && exit 1; printf "%s\\n" "$CLOCK"');
	executable('sleep', 'exit 0');
	try {
		const result = spawnSync(
			'/bin/sh',
			[
				'-c',
				command
					.replace('PATH=/usr/sbin:/usr/bin:/sbin:/bin;', `PATH=${dir}:/usr/bin:/bin;`)
					.replaceAll('/sys/module/drivetemp', driver),
			],
			{
				env: {
					...process.env,
					DRIVER: driver,
					TRIES: tries,
					BLOCKS: blocks,
					FAILS: String(options.fails ?? 0),
					CLOCK: options.clock ?? '1:12',
					BLOCK_FAILS: options.blockFails ? '1' : '0',
					CLOCK_FAILS: options.clockFails ? '1' : '0',
				},
				encoding: 'utf8',
			},
		);
		return {
			status: result.status,
			tries: existsSync(tries) ? Number(readFileSync(tries, 'utf8').trim()) : 0,
			blocks: existsSync(blocks) ? readFileSync(blocks, 'utf8').trim() : '',
			unloaded: !existsSync(driver),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe('managed commands executed by the NAS shell', () => {
	test('retries a busy driver and reports success only once it unloads', () => {
		expect(run(MANAGED_CRON_COMMAND, { fails: 2 })).toEqual({
			status: 0,
			tries: 3,
			blocks: 'call alert.block_source SMART 4000',
			unloaded: true,
		});
	});
	test('a successful SMART block cannot hide a persistent unload failure', () => {
		expect(run(MANAGED_CRON_COMMAND, { fails: 5 })).toEqual({
			status: 1,
			tries: 5,
			blocks: 'call alert.block_source SMART 4000',
			unloaded: false,
		});
	});
	test('a failed SMART block is also a failure', () => {
		expect(run(MANAGED_CRON_COMMAND, { blockFails: true }).status).toBe(1);
	});
	for (const clock of ['7:02', '7:03']) {
		test(`an immediate apply at ${clock} unloads the driver without blocking SMART`, () => {
			expect(run(MANAGED_CRON_COMMAND, { clock })).toEqual({ status: 0, tries: 1, blocks: '', unloaded: true });
		});
	}
	for (const clock of ['7:01', '7:04', '1:02']) {
		test(`SMART blocking resumes outside the window at ${clock}`, () => {
			expect(run(MANAGED_CRON_COMMAND, { clock }).blocks).toBe('call alert.block_source SMART 4000');
		});
	}
	test('an already unloaded driver needs no modprobe', () => {
		expect(run(MANAGED_CRON_COMMAND, { unloaded: true }).tries).toBe(0);
	});
	test('an unreadable clock cannot accidentally suppress the weekly check', () => {
		const result = run(MANAGED_CRON_COMMAND, { clockFails: true });
		expect(result.status).toBe(1);
		expect(result.blocks).toBe('');
	});
	test('Post Init also retries and returns a persistent unload failure', () => {
		expect(run(MANAGED_INIT_COMMAND, { fails: 2 }).status).toBe(0);
		expect(run(MANAGED_INIT_COMMAND, { fails: 5 }).status).toBe(1);
	});
	test('the Sunday job still unloads the driver hourly inside the SMART window', () => {
		expect(managedSpindown().cron_jobs[1]!.schedule).toEqual({
			minute: '0',
			hour: '*',
			dom: '*',
			month: '*',
			dow: '0',
		});
	});
});
