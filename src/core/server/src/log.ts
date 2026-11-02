import { closeSync, fstatSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { LOG_LEVEL_NAMES, type LogLevelName } from '@spinwatch/shared';

// Core's one logger (#34). See the `src/log.ts` row in src/core/server/CLAUDE.md.

export const LOG_LEVELS = LOG_LEVEL_NAMES;
export type LogLevel = LogLevelName;
export type LogFields = Record<string, unknown>;

export type Logger = {
	debug: (msg: string, fields?: LogFields) => void;
	info: (msg: string, fields?: LogFields) => void;
	warn: (msg: string, fields?: LogFields) => void;
	error: (msg: string, fields?: LogFields) => void;
};

export type LogSink = { write: (line: string) => void };

const RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

// Same vocabulary as the probe's server.ParseLevel, `warning` included.
export function parseLogLevel(raw: string | null | undefined): LogLevel | null {
	const name = (raw ?? '').trim().toLowerCase();
	if (name === 'warning') return 'warn';
	return (LOG_LEVELS as readonly string[]).includes(name) ? (name as LogLevel) : null;
}

export const CORE_LOG_FILE = 'core.log';
export const LOG_FILE_MAX_BYTES = 5 << 20;
export const LOG_FILE_BACKUPS = 3;

// The probe's internal/logfile, ported: rotate once a write crosses maxBytes,
// shifting path.1 → path.2 … and dropping path.<backups>.
export class RotatingFile implements LogSink {
	private fd: number;
	private size: number;

	constructor(
		private path: string,
		private maxBytes = LOG_FILE_MAX_BYTES,
		private backups = LOG_FILE_BACKUPS,
	) {
		this.fd = openSync(path, 'a', 0o644);
		this.size = fstatSync(this.fd).size;
	}

	write(line: string): void {
		const bytes = Buffer.from(line);
		writeSync(this.fd, bytes);
		this.size += bytes.length;
		if (this.size >= this.maxBytes) this.rotate();
	}

	close(): void {
		closeSync(this.fd);
	}

	private rotate(): void {
		closeSync(this.fd);
		rmSync(`${this.path}.${this.backups}`, { force: true });
		for (let backup = this.backups - 1; backup >= 1; backup--) {
			try {
				renameSync(`${this.path}.${backup}`, `${this.path}.${backup + 1}`);
			} catch {}
		}
		renameSync(this.path, `${this.path}.1`);
		this.fd = openSync(this.path, 'a', 0o644);
		this.size = 0;
	}
}

export const stdoutSink: LogSink = { write: line => void process.stdout.write(line) };

const BASE_KEYS = new Set(['time', 'level', 'msg']);

function encodeValue(_key: string, value: unknown): unknown {
	if (typeof value === 'bigint') return value.toString();
	if (value instanceof Error) return value.message;
	return value;
}

// slog's JSONHandler shape — time, level, msg, then the attributes — so the
// log reader parses core.log and probe.log with one function. A field named
// like a base key is suffixed rather than allowed to overwrite it.
export function formatLine(at: Date, level: LogLevel, msg: string, fields?: LogFields): string {
	const record: Record<string, unknown> = { time: at.toISOString(), level: level.toUpperCase(), msg };
	for (const [key, value] of Object.entries(fields ?? {})) record[BASE_KEYS.has(key) ? `${key}_` : key] = value;
	try {
		return JSON.stringify(record, encodeValue);
	} catch {
		const flat = Object.fromEntries(Object.entries(record).map(([k, v]) => [k, typeof v === 'string' ? v : String(v)]));
		return JSON.stringify(flat);
	}
}

export class CoreLogger implements Logger {
	private sinkFailed = false;

	constructor(
		private level: LogLevel = 'info',
		private sinks: LogSink[] = [stdoutSink],
		private now: () => Date = () => new Date(),
	) {}

	getLevel(): LogLevel {
		return this.level;
	}

	setLevel(level: LogLevel): void {
		this.level = level;
	}

	setSinks(sinks: LogSink[]): void {
		this.sinks = sinks;
	}

	enabled(level: LogLevel): boolean {
		return RANK[level] >= RANK[this.level];
	}

	debug = (msg: string, fields?: LogFields) => this.emit('debug', msg, fields);
	info = (msg: string, fields?: LogFields) => this.emit('info', msg, fields);
	warn = (msg: string, fields?: LogFields) => this.emit('warn', msg, fields);
	error = (msg: string, fields?: LogFields) => this.emit('error', msg, fields);

	private emit(level: LogLevel, msg: string, fields?: LogFields): void {
		if (!this.enabled(level)) return;
		const line = `${formatLine(this.now(), level, msg, fields)}\n`;
		for (const sink of this.sinks) {
			try {
				sink.write(line);
			} catch (e) {
				// A full disk must not take logging, or the caller, down with it.
				if (!this.sinkFailed) {
					this.sinkFailed = true;
					process.stderr.write(`log sink failed, continuing without it: ${e}\n`);
				}
			}
		}
	}
}

export const log = new CoreLogger(parseLogLevel(process.env.LOG_LEVEL) ?? 'info');

let bootLevel: LogLevel = log.getLevel();

// The level LOG_LEVEL gave this process — what the Settings control shows when
// no level is stored.
export function bootLogLevel(): LogLevel {
	return bootLevel;
}

// Called once from index.ts. Without LOG_DIR, or with one core cannot write,
// logging stays on stdout alone, as the probe's does.
export function configureLogging(env: NodeJS.ProcessEnv = process.env, target: CoreLogger = log): RotatingFile | null {
	const parsed = parseLogLevel(env.LOG_LEVEL);
	bootLevel = parsed ?? 'info';
	target.setLevel(bootLevel);
	target.setSinks([stdoutSink]);
	if (env.LOG_LEVEL && !parsed) target.warn('ignoring invalid LOG_LEVEL, using info', { value: env.LOG_LEVEL });

	const dir = env.LOG_DIR ?? '';
	if (!dir) return null;
	const path = join(dir, CORE_LOG_FILE);
	try {
		const file = new RotatingFile(path);
		target.setSinks([stdoutSink, file]);
		return file;
	} catch (e) {
		target.warn('core log file unavailable, logging to stdout only', { path, err: e });
		return null;
	}
}

export const errString = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const REMIND_MS = 60 * 60 * 1000;

export type FailureLatch = {
	fail: (err: unknown, fields?: LogFields) => void;
	ok: () => void;
};

// For a call retried every tick. The first failure, a different error, and an
// hour of the same one warn; repeats in between go to debug, so raising the
// level shows every attempt. Recovery is one info line.
export function failureLatch(
	logger: Logger,
	messages: { failing: string; recovered: string },
	now: () => number = Date.now,
): FailureLatch {
	let failures = 0;
	let lastErr = '';
	let warnedAt = 0;
	return {
		fail(err, fields) {
			failures++;
			const text = errString(err);
			const at = now();
			const record = { ...fields, err: text, failures };
			if (failures === 1 || text !== lastErr || at - warnedAt >= REMIND_MS) {
				logger.warn(messages.failing, record);
				warnedAt = at;
			} else {
				logger.debug(messages.failing, record);
			}
			lastErr = text;
		},
		ok() {
			if (failures > 0) logger.info(messages.recovered, { failures });
			failures = 0;
			lastErr = '';
		},
	};
}
