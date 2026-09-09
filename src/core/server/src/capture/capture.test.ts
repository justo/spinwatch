import { describe, expect, it, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readCapture, latestRunDir } from './index';
import { parseEventLine, scanZevents, summariseScan, summariseZevents } from './zevents';

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'sw-capture-'));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function makeRun(
	name: string,
	opts: {
		status?: Record<string, unknown> | null;
		zevents?: string;
		resumes?: string;
		stages?: { dirName: string; manifest?: Record<string, unknown> | null }[];
	} = {},
): string {
	const runDir = join(dir, name);
	mkdirSync(join(runDir, 'stages'), { recursive: true });
	writeFileSync(
		join(runDir, 'run.json'),
		JSON.stringify({ run_id: name, started_at: 1000, host: 'mynas', pool: 'pool2', note: '' }),
	);
	if (opts.status !== null) {
		writeFileSync(
			join(runDir, 'status.json'),
			JSON.stringify({
				updated_at: 2000,
				follower_alive: true,
				ring_used: 40,
				ring_limit: 512,
				stopped_at: null,
				...opts.status,
			}),
		);
	}
	if (opts.zevents !== undefined) writeFileSync(join(runDir, 'zevents.log'), opts.zevents);
	if (opts.resumes !== undefined) writeFileSync(join(runDir, 'resumes'), opts.resumes);
	for (const stage of opts.stages ?? []) {
		const stageDir = join(runDir, 'stages', stage.dirName);
		mkdirSync(stageDir, { recursive: true });
		writeFileSync(join(stageDir, 'zpool-status.txt'), 'x'.repeat(10));
		if (stage.manifest !== null) {
			writeFileSync(join(stageDir, 'stage.json'), JSON.stringify(stage.manifest ?? {}));
		}
	}
	return runDir;
}

const LOG = [
	'TIME                           CLASS',
	'Sep 08 2026 14:21:00.000000000 sysevent.fs.zfs.resilver_start',
	'        pool_name = "pool2"',
	'        pool_guid = 0x1',
	'Sep 08 2026 14:22:00.000000000 ereport.fs.zfs.checksum',
	'        vdev_path = "/dev/sdb1"',
	'Sep 08 2026 14:23:00.000000000 ereport.fs.zfs.checksum',
	'Sep 08 2026 15:00:00.000000000 sysevent.fs.zfs.resilver_finish',
	'',
].join('\n');

describe('parseEventLine', () => {
	it('splits a timestamp containing spaces from the trailing class', () => {
		expect(parseEventLine('Sep 08 2026 14:21:00.000000000 sysevent.fs.zfs.resilver_start')).toEqual({
			at: 'Sep 08 2026 14:21:00.000000000',
			class: 'sysevent.fs.zfs.resilver_start',
		});
	});

	it('ignores the header, indented detail lines and blanks', () => {
		expect(parseEventLine('TIME                           CLASS')).toBeNull();
		expect(parseEventLine('        pool_name = "pool2"')).toBeNull();
		expect(parseEventLine('')).toBeNull();
	});
});

describe('summariseZevents', () => {
	it('counts events, not lines, and ranks classes by frequency', async () => {
		const path = join(dir, 'z.log');
		writeFileSync(path, LOG);
		const summary = await summariseZevents(path);
		expect(summary.count).toBe(4);
		expect(summary.classes[0]).toEqual({ class: 'ereport.fs.zfs.checksum', count: 2 });
		expect(summary.classes.map(c => c.class)).toContain('sysevent.fs.zfs.resilver_finish');
	});

	it('returns the newest events oldest-first when the log exceeds the ring', async () => {
		const path = join(dir, 'many.log');
		const lines = Array.from(
			{ length: 100 },
			(_, i) => `Sep 08 2026 14:00:${String(i).padStart(2, '0')}.0 class.n${i}`,
		);
		writeFileSync(path, lines.join('\n'));
		const summary = await summariseZevents(path, 3);
		expect(summary.count).toBe(100);
		expect(summary.recent.map(e => e.class)).toEqual(['class.n97', 'class.n98', 'class.n99']);
	});

	it('is empty rather than throwing when the follower has written nothing yet', async () => {
		const summary = await summariseZevents(join(dir, 'missing.log'));
		expect(summary).toEqual({ count: 0, classes: [], recent: [], bytes: 0 });
	});
});

describe('scanZevents', () => {
	// The follower appends for the whole run, so resuming has to land on exactly
	// the same numbers a cold full pass would give — otherwise the cheap path is
	// only cheap because it is wrong.
	it('resuming an appended log matches a full pass', async () => {
		const path = join(dir, 'grow.log');
		writeFileSync(path, LOG);
		const first = await scanZevents(path);

		appendFileSync(path, 'Sep 08 2026 14:31:00.0 ereport.fs.zfs.io\n');
		const resumed = summariseScan(await scanZevents(path, first));

		expect(resumed).toEqual(await summariseZevents(path));
		expect(resumed.count).toBe(5);
	});

	it('completes a half-written trailing line on the next scan rather than counting it twice', async () => {
		const path = join(dir, 'partial.log');
		writeFileSync(path, 'Sep 08 2026 14:00:00.0 class.a\nSep 08 2026 14:01:00.0 class');
		const partial = await scanZevents(path);
		// The tail parses as an event on its own, so it counts for this reading.
		expect(summariseScan(partial).count).toBe(2);

		appendFileSync(path, '.b\n');
		const done = summariseScan(await scanZevents(path, partial));
		expect(done.count).toBe(2);
		expect(done.classes.map(c => c.class).sort()).toEqual(['class.a', 'class.b']);
	});

	it('rescans from zero when the log shrank, rather than trusting stale offsets', async () => {
		const path = join(dir, 'reset.log');
		writeFileSync(path, LOG);
		const stale = await scanZevents(path);

		writeFileSync(path, 'Sep 08 2026 15:00:00.0 class.only\n');
		const summary = summariseScan(await scanZevents(path, stale));
		expect(summary.count).toBe(1);
		expect(summary).toEqual(await summariseZevents(path));
	});
});

describe('readCapture', () => {
	it('reports not configured when no run directory exists', async () => {
		const status = await readCapture(dir);
		expect(status.configured).toBe(false);
		expect(status.run).toBeNull();
	});

	it('reads the newest run, not the first', async () => {
		makeRun('run-20260901-100000');
		makeRun('run-20260908-140000');
		expect(latestRunDir(dir)).toEndWith('run-20260908-140000');
		const status = await readCapture(dir);
		expect(status.run?.run_id).toBe('run-20260908-140000');
	});

	it('is running while the heartbeat is fresh', async () => {
		makeRun('run-1', { status: { updated_at: 5000 } });
		const status = await readCapture(dir, 5030);
		expect(status.run?.state).toBe('running');
		expect(status.run?.follower_alive).toBe(true);
	});

	it('is stale, with no live follower, when the heartbeat stopped without a clean stop', async () => {
		makeRun('run-1', { status: { updated_at: 5000, follower_alive: true } });
		const status = await readCapture(dir, 9000);
		expect(status.run?.state).toBe('stale');
		// follower_alive was read at a heartbeat over an hour old. Reporting it as
		// current would have a capture whose host rebooted claim a live reader.
		expect(status.run?.follower_alive).toBe(false);
	});

	it('is stopped, with no live follower, once stopped_at is set', async () => {
		makeRun('run-1', { status: { updated_at: 5000, stopped_at: 5001, follower_alive: true } });
		const status = await readCapture(dir, 5010);
		expect(status.run?.state).toBe('stopped');
		// The script's last heartbeat can race its own kill; a stopped capture
		// must never render as still following.
		expect(status.run?.follower_alive).toBe(false);
	});

	it('orders stages by seq and sums their bytes', async () => {
		makeRun('run-1', {
			stages: [
				{ dirName: '02-post-insert', manifest: { seq: 2, name: 'post-insert', at: 20, files: ['a'], errors: [] } },
				{ dirName: '01-pre-pull', manifest: { seq: 1, name: 'pre-pull', at: 10, files: ['a'], errors: [] } },
			],
		});
		const status = await readCapture(dir);
		expect(status.run?.stages.map(s => s.name)).toEqual(['pre-pull', 'post-insert']);
		// Every file on disk, not just the ones the manifest lists — the manifest
		// omits itself, and a partial stage has files it never got to record.
		expect(status.run?.stages[0]?.bytes).toBeGreaterThan(10);
	});

	it('keeps a stage caught mid-write, deriving its name from the directory', async () => {
		makeRun('run-1', { stages: [{ dirName: '03-resilver-mid', manifest: null }] });
		const status = await readCapture(dir);
		expect(status.run?.stages).toHaveLength(1);
		expect(status.run?.stages[0]).toMatchObject({ seq: 3, name: 'resilver-mid', files: [] });
	});

	it('survives a run whose status.json has not been written yet', async () => {
		makeRun('run-1', { status: null });
		const status = await readCapture(dir, 100);
		expect(status.run?.state).toBe('stale');
		expect(status.run?.ring_limit).toBe(0);
	});

	it('has no resume points on a run that was never interrupted', async () => {
		makeRun('run-1');
		expect((await readCapture(dir)).run?.resumed_at).toEqual([]);
	});

	it('reports each resume, so the gap it left is not read as a quiet pool', async () => {
		makeRun('run-1', { resumes: '1700000000\n1700009999\n' });
		expect((await readCapture(dir)).run?.resumed_at).toEqual([1700000000, 1700009999]);
	});

	it('ignores junk in the resumes file rather than rendering NaN', async () => {
		makeRun('run-1', { resumes: '1700000000\n\nnot-a-timestamp\n0\n' });
		expect((await readCapture(dir)).run?.resumed_at).toEqual([1700000000]);
	});

	it('summarises the follower log alongside the run', async () => {
		makeRun('run-1', { zevents: LOG });
		const status = await readCapture(dir);
		expect(status.run?.zevents.count).toBe(4);
	});
});
