import { describe, expect, it } from 'bun:test';
import { parseEventLine } from './zevents';

// The only capture in the repo is the probe's, so this reads across the trees
// rather than keeping a second copy that can drift from it.
const testdata = `${import.meta.dir}/../../../../probe/test/hostsim/testdata/zpool`;
const fixture = Bun.file(`${testdata}/events-v.txt`);
const droppedPath = `${testdata}/events-v-dropped.txt`;

describe('parseEventLine against a captured zpool events -v log', () => {
	it('reads one event per unindented line and nothing else', async () => {
		const lines = (await fixture.text()).split('\n');
		const events = lines.map(parseEventLine).filter(event => event !== null);

		// Five events in the capture; everything else is the header, the blank
		// separators and the indented detail lines.
		expect(events).toHaveLength(5);
		expect(events[0]).toEqual({
			at: 'Sep 19 2026 21:41:54.476000000',
			class: 'sysevent.fs.zfs.history_event',
		});
		expect(events.map(event => event.class)).toEqual([
			'sysevent.fs.zfs.history_event',
			'sysevent.fs.zfs.config_sync',
			'sysevent.fs.zfs.pool_import',
			'sysevent.fs.zfs.history_event',
			'sysevent.fs.zfs.config_sync',
		]);
	});

	it('does not mistake a detail line for an event', async () => {
		const lines = (await fixture.text()).split('\n');
		// `history_internal_str` carries spaces and an `=`, the shape most
		// likely to be read as "timestamp then class" if the indent check ever
		// went away.
		const detail = lines.find(line => line.includes('history_internal_str'));
		expect(detail).toBeDefined();
		expect(parseEventLine(detail as string)).toBeNull();
	});

	it('does not count the dropped-events notice as an event', async () => {
		const lines = (await Bun.file(droppedPath).text()).split('\n');
		expect(lines).toContain('dropped 1 events');
		const events = lines.map(parseEventLine).filter(event => event !== null);
		expect(events.map(event => event.class)).toEqual([
			'sysevent.fs.zfs.history_event',
			'sysevent.fs.zfs.history_event',
		]);
	});

	it('counts the same as capture.sh', async () => {
		const script = await Bun.file(`${import.meta.dir}/../../../../../tools/replace-capture/capture.sh`).text();
		const program = script.match(/^ZEVENT_COUNT_AWK='(.*)'$/m)?.[1];
		expect(program).toBeDefined();
		const awk = Bun.spawnSync(['awk', program as string, droppedPath]);
		expect(awk.stdout.toString().trim()).toBe('2');
	});
});
