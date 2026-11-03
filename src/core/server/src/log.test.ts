import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
	CoreLogger,
	RotatingFile,
	configureLogging,
	failureLatch,
	formatLine,
	parseLogLevel,
	type LogSink,
} from './log';
import { parseLine } from './logs';

function capture(): LogSink & { lines: string[]; records: () => Record<string, unknown>[] } {
	const lines: string[] = [];
	return {
		lines,
		write: line => void lines.push(line),
		records: () => lines.map(l => JSON.parse(l) as Record<string, unknown>),
	};
}

const FIXED = new Date('2026-06-25T04:00:00.123Z');

describe('levels', () => {
	test('drops records below the current level and applies a new level immediately', () => {
		const sink = capture();
		const logger = new CoreLogger('warn', [sink], () => FIXED);
		logger.debug('d');
		logger.info('i');
		logger.warn('w');
		logger.error('e');
		expect(sink.records().map(r => r.msg)).toEqual(['w', 'e']);

		logger.setLevel('debug');
		logger.debug('d2');
		expect(sink.records().at(-1)).toMatchObject({ level: 'DEBUG', msg: 'd2' });
	});

	test('parses the probe vocabulary, case-insensitively', () => {
		expect(parseLogLevel('DEBUG')).toBe('debug');
		expect(parseLogLevel(' warning ')).toBe('warn');
		expect(parseLogLevel('error')).toBe('error');
		expect(parseLogLevel('verbose')).toBeNull();
		expect(parseLogLevel(undefined)).toBeNull();
	});

	test('methods work detached from the instance', () => {
		const sink = capture();
		const { info } = new CoreLogger('info', [sink], () => FIXED);
		info('detached');
		expect(sink.records()[0]!.msg).toBe('detached');
	});
});

describe('line shape', () => {
	test("is slog's JSON: time, upper-case level, msg, then fields — one object per line", () => {
		const line = formatLine(FIXED, 'warn', 'probe /pools failed', { err: 'timeout', count: 2 });
		expect(Object.keys(JSON.parse(line))).toEqual(['time', 'level', 'msg', 'err', 'count']);
		expect(JSON.parse(line)).toEqual({
			time: '2026-06-25T04:00:00.123Z',
			level: 'WARN',
			msg: 'probe /pools failed',
			err: 'timeout',
			count: 2,
		});
		expect(line).not.toContain('\n');
	});

	test('the reader parses it exactly as it parses a probe line', () => {
		const entry = parseLine(formatLine(FIXED, 'info', 'state change', { device: '/dev/sda' }), 'core');
		expect(entry).toEqual({
			time: FIXED.getTime(),
			level: 'INFO',
			msg: 'state change',
			source: 'core',
			attrs: { device: '/dev/sda' },
		});
	});

	test('a field cannot overwrite a base key, and awkward values still serialise', () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		const record = JSON.parse(formatLine(FIXED, 'info', 'm', { msg: 'x', err: new Error('boom'), n: 10n }));
		expect(record).toMatchObject({ msg: 'm', msg_: 'x', err: 'boom', n: '10' });
		expect(() => JSON.parse(formatLine(FIXED, 'info', 'm', { circular }))).not.toThrow();
	});

	test('a failing sink does not stop the others', () => {
		const good = capture();
		const logger = new CoreLogger('info', [
			{
				write: () => {
					throw new Error('disk full');
				},
			},
			good,
		]);
		const stderr = process.stderr.write;
		process.stderr.write = (() => true) as typeof process.stderr.write;
		try {
			logger.info('still here');
		} finally {
			process.stderr.write = stderr;
		}
		expect(good.records()[0]!.msg).toBe('still here');
	});

	test('a sink that recovers and fails again is reported again', () => {
		let failing = true;
		const logger = new CoreLogger('info', [
			{
				write: () => {
					if (failing) throw new Error('disk full');
				},
			},
		]);
		const reports: string[] = [];
		const stderr = process.stderr.write;
		process.stderr.write = ((s: string) => reports.push(s) > 0) as typeof process.stderr.write;
		try {
			logger.info('a');
			logger.info('b');
			failing = false;
			logger.info('c');
			failing = true;
			logger.info('d');
		} finally {
			process.stderr.write = stderr;
		}
		expect(reports).toHaveLength(2);
	});
});

describe('changing level', () => {
	test('the change is logged at whichever level is more verbose, never filtered by itself', () => {
		const sink = capture();
		const logger = new CoreLogger('error', [sink], () => FIXED);
		logger.changeLevel('debug', { because: 'test' });
		logger.changeLevel('error');
		expect(sink.records()).toEqual([
			expect.objectContaining({ msg: 'core log level changed', from: 'error', to: 'debug', because: 'test' }),
			expect.objectContaining({ msg: 'core log level changed', from: 'debug', to: 'error' }),
		]);
		expect(logger.getLevel()).toBe('error');
	});

	test('a change to the current level says nothing', () => {
		const sink = capture();
		new CoreLogger('info', [sink]).changeLevel('info');
		expect(sink.lines).toEqual([]);
	});

	test('the boot level belongs to each logger, not the module', () => {
		const a = new CoreLogger();
		const b = new CoreLogger('error');
		const stdout = process.stdout.write;
		process.stdout.write = (() => true) as typeof process.stdout.write;
		try {
			configureLogging({ LOG_LEVEL: 'debug' }, a);
		} finally {
			process.stdout.write = stdout;
		}
		expect(a.bootLevel).toBe('debug');
		expect(b.bootLevel).toBe('error');
	});
});

describe('rotation', () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'spinwatch-log-'));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test('rotates once a write crosses maxBytes and keeps only N backups', () => {
		const path = join(dir, 'core.log');
		const file = new RotatingFile(path, 10, 2);
		for (const n of [1, 2, 3, 4]) file.write(`line-${n}-xxx\n`);
		file.close();

		expect(readFileSync(path, 'utf8')).toBe('');
		expect(readFileSync(`${path}.1`, 'utf8')).toBe('line-4-xxx\n');
		expect(readFileSync(`${path}.2`, 'utf8')).toBe('line-3-xxx\n');
		expect(existsSync(`${path}.3`)).toBe(false);
	});

	test('appends to an existing file and counts its size toward the limit', () => {
		const path = join(dir, 'core.log');
		writeFileSync(path, '12345678\n');
		const file = new RotatingFile(path, 12, 3);
		file.write('abc\n');
		file.close();
		expect(readFileSync(`${path}.1`, 'utf8')).toBe('12345678\nabc\n');
	});

	test('a log file deleted under it never sends a line to a descriptor someone else now holds', () => {
		const path = join(dir, 'core.log');
		const victimPath = join(dir, 'victim');
		const file = new RotatingFile(path, 20, 2);
		file.write('before\n');
		rmSync(path);
		// Crosses maxBytes: the rename of the deleted file fails mid-rotation.
		file.write('crossing-the-limit\n');
		const victim = openSync(victimPath, 'w');
		try {
			file.write('after\n');
		} finally {
			closeSync(victim);
			file.close();
		}
		expect(readFileSync(victimPath, 'utf8')).toBe('');
		expect(readFileSync(path, 'utf8')).toBe('after\n');
	});

	test('a file that cannot be reopened drops lines, then picks up again once it can', () => {
		const logDir = join(dir, 'logs');
		mkdirSync(logDir);
		const path = join(logDir, 'core.log');
		let now = 0;
		const file = new RotatingFile(path, 10, 1, () => now);
		rmSync(logDir, { recursive: true });
		expect(() => file.write('rotates-into-nothing\n')).not.toThrow();
		expect(() => file.write('dropped\n')).not.toThrow();

		mkdirSync(logDir);
		file.write('still-waiting\n');
		now += 30_000;
		file.write('back\n');
		file.close();
		expect(readFileSync(path, 'utf8')).toBe('back\n');
	});

	test('configureLogging writes core.log in LOG_DIR at the LOG_LEVEL given', () => {
		const logger = new CoreLogger();
		const stdout = process.stdout.write;
		process.stdout.write = (() => true) as typeof process.stdout.write;
		try {
			const file = configureLogging({ LOG_DIR: dir, LOG_LEVEL: 'warn' }, logger);
			logger.info('dropped');
			logger.warn('kept');
			file?.close();
		} finally {
			process.stdout.write = stdout;
		}
		const lines = readFileSync(join(dir, 'core.log'), 'utf8').trim().split('\n');
		expect(lines.map(l => JSON.parse(l).msg)).toEqual(['kept']);
		expect(logger.getLevel()).toBe('warn');
	});

	test('an unwritable LOG_DIR falls back to stdout alone', () => {
		const logger = new CoreLogger();
		const out: string[] = [];
		const stdout = process.stdout.write;
		process.stdout.write = ((s: string) => out.push(s) > 0) as typeof process.stdout.write;
		try {
			expect(configureLogging({ LOG_DIR: join(dir, 'missing', 'deeper') }, logger)).toBeNull();
		} finally {
			process.stdout.write = stdout;
		}
		expect(out.join('')).toContain('core log file unavailable');
	});
});

describe('failureLatch', () => {
	function recording() {
		const calls: Array<[string, string, Record<string, unknown> | undefined]> = [];
		const push = (level: string) => (msg: string, fields?: Record<string, unknown>) =>
			void calls.push([level, msg, fields]);
		return { calls, logger: { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') } };
	}
	const messages = { failing: 'probe /pools failed', recovered: 'probe /pools answering again' };

	test('warns on the first failure, drops repeats to debug, and says when it recovers', () => {
		const { calls, logger } = recording();
		const latch = failureLatch(logger, messages, () => 0);
		latch.fail(new Error('timeout'));
		latch.fail(new Error('timeout'));
		latch.fail(new Error('timeout'));
		latch.ok();
		latch.ok();
		expect(calls.map(([level]) => level)).toEqual(['warn', 'debug', 'debug', 'info']);
		expect(calls[2]![2]).toMatchObject({ err: 'timeout', failures: 3 });
		expect(calls[3]).toEqual(['info', 'probe /pools answering again', { failures: 3 }]);
	});

	test('a different error, or an hour of the same one, warns again', () => {
		const { calls, logger } = recording();
		let now = 0;
		const latch = failureLatch(logger, messages, () => now);
		latch.fail('status 503');
		latch.fail('status 404');
		now += 60 * 60 * 1000;
		latch.fail('status 404');
		expect(calls.map(([level]) => level)).toEqual(['warn', 'warn', 'warn']);
	});
});
