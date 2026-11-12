import { closeSync, fchmodSync, fstatSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { LOG_LEVEL_NAMES, type LogLevelName } from '@spinwatch/shared';

// Core's one logger (#34). See the `src/log.ts` row in src/core/server/CLAUDE.md.

export type LogFields = Record<string, unknown>;

export type Logger = {
	debug: (msg: string, fields?: LogFields) => void;
	info: (msg: string, fields?: LogFields) => void;
	warn: (msg: string, fields?: LogFields) => void;
	error: (msg: string, fields?: LogFields) => void;
};

export type LogSink = { write: (line: string) => void };

const RANK: Record<LogLevelName, number> = { debug: 0, info: 1, warn: 2, error: 3 };

// The keys every line starts with, in slog's order. The reader splits on them too.
export const LOG_BASE_KEYS: ReadonlySet<string> = new Set(['time', 'level', 'msg']);

// Same vocabulary as the probe's server.ParseLevel, `warning` included.
export function parseLogLevel(raw: string | null | undefined): LogLevelName | null {
	const name = (raw ?? '').trim().toLowerCase();
	if (name === 'warning') return 'warn';
	return (LOG_LEVEL_NAMES as readonly string[]).includes(name) ? (name as LogLevelName) : null;
}

export const CORE_LOG_FILE = 'core.log';
export const LOG_FILE_MAX_BYTES = 5 << 20;
export const LOG_FILE_BACKUPS = 3;
const REOPEN_RETRY_MS = 30_000;
const CLOSED = -1;

// The probe's internal/logfile, ported. `fd` is CLOSED whenever it is not ours:
// a closed descriptor's number is reused by the next open anywhere in the
// process, and writing to it would land lines in someone else's file.
export class RotatingFile implements LogSink {
	private fd = CLOSED;
	private size = 0;
	private retryAt = 0;

	constructor(
		private path: string,
		private maxBytes = LOG_FILE_MAX_BYTES,
		private backups = LOG_FILE_BACKUPS,
		private now: () => number = Date.now,
	) {
		this.fd = openSync(path, 'a', 0o600);
		// A core.log created before #497 is 0644; the mode only applies on creation.
		try {
			fchmodSync(this.fd, 0o600);
		} catch {
			// A file someone else owns stays as it is.
		}
		this.size = fstatSync(this.fd).size;
	}

	write(line: string): void {
		if (this.fd === CLOSED && !this.reopen()) return;
		const bytes = Buffer.from(line);
		writeSync(this.fd, bytes);
		this.size += bytes.length;
		if (this.size >= this.maxBytes) this.rotate();
	}

	close(): void {
		const fd = this.fd;
		this.fd = CLOSED;
		if (fd !== CLOSED) closeSync(fd);
	}

	// Best-effort shifts: a backup or the file itself may be gone (deleted under
	// us). Only the reopen decides whether writing continues.
	private rotate(): void {
		const attempt = (fn: () => void) => {
			try {
				fn();
			} catch {}
		};
		attempt(() => this.close());
		this.size = 0;
		attempt(() => rmSync(`${this.path}.${this.backups}`, { force: true }));
		for (let backup = this.backups - 1; backup >= 1; backup--) {
			attempt(() => renameSync(`${this.path}.${backup}`, `${this.path}.${backup + 1}`));
		}
		attempt(() => renameSync(this.path, `${this.path}.1`));
		this.retryAt = 0;
		this.reopen();
	}

	// While the file cannot be opened, writes are dropped and the open is retried
	// every REOPEN_RETRY_MS rather than on every line.
	private reopen(): boolean {
		if (this.now() < this.retryAt) return false;
		try {
			this.fd = openSync(this.path, 'a', 0o600);
			this.size = fstatSync(this.fd).size;
			return true;
		} catch {
			this.fd = CLOSED;
			this.size = 0;
			this.retryAt = this.now() + REOPEN_RETRY_MS;
			return false;
		}
	}
}

export const stdoutSink: LogSink = { write: line => void process.stdout.write(line) };

function encodeValue(_key: string, value: unknown): unknown {
	if (typeof value === 'bigint') return value.toString();
	if (value instanceof Error) return value.message;
	return value;
}

// slog's JSONHandler shape — time, level, msg, then the attributes — so the
// log reader parses core.log and probe.log with one function. A field named
// like a base key is suffixed rather than allowed to overwrite it.
export function formatLine(at: Date, level: LogLevelName, msg: string, fields?: LogFields): string {
	const record: Record<string, unknown> = { time: at.toISOString(), level: level.toUpperCase(), msg };
	for (const [key, value] of Object.entries(fields ?? {})) record[LOG_BASE_KEYS.has(key) ? `${key}_` : key] = value;
	try {
		return JSON.stringify(record, encodeValue);
	} catch {
		const flat = Object.fromEntries(Object.entries(record).map(([k, v]) => [k, typeof v === 'string' ? v : String(v)]));
		return JSON.stringify(flat);
	}
}

export class CoreLogger implements Logger {
	private sinkFailed = false;
	/** The level LOG_LEVEL gave this logger: what applies while none is stored. */
	bootLevel: LogLevelName;

	constructor(
		private level: LogLevelName = 'info',
		private sinks: LogSink[] = [stdoutSink],
		private now: () => Date = () => new Date(),
	) {
		this.bootLevel = level;
	}

	getLevel(): LogLevelName {
		return this.level;
	}

	setLevel(level: LogLevelName): void {
		this.level = level;
	}

	// Says so at whichever of the two levels is more verbose, so the line is
	// never filtered out by the change it records.
	changeLevel(level: LogLevelName, fields?: LogFields): void {
		const from = this.level;
		if (from === level) return;
		const announce = () => this.info('core log level changed', { from, to: level, ...fields });
		if (RANK[level] <= RANK[from]) {
			this.level = level;
			announce();
		} else {
			announce();
			this.level = level;
		}
	}

	setSinks(sinks: LogSink[]): void {
		this.sinks = sinks;
	}

	enabled(level: LogLevelName): boolean {
		return RANK[level] >= RANK[this.level];
	}

	debug = (msg: string, fields?: LogFields) => this.emit('debug', msg, fields);
	info = (msg: string, fields?: LogFields) => this.emit('info', msg, fields);
	warn = (msg: string, fields?: LogFields) => this.emit('warn', msg, fields);
	error = (msg: string, fields?: LogFields) => this.emit('error', msg, fields);

	private emit(level: LogLevelName, msg: string, fields?: LogFields): void {
		if (!this.enabled(level)) return;
		const line = `${formatLine(this.now(), level, msg, fields)}\n`;
		let failed = false;
		for (const sink of this.sinks) {
			try {
				sink.write(line);
			} catch (e) {
				// A full disk must not take logging, or the caller, down with it.
				failed = true;
				if (!this.sinkFailed) process.stderr.write(`log sink failed, continuing without it: ${e}\n`);
			}
		}
		// Re-armed by a clean write, so a later failure is reported again.
		this.sinkFailed = failed;
	}
}

export const log = new CoreLogger(parseLogLevel(process.env.LOG_LEVEL) ?? 'info');

// Called once from index.ts. Without LOG_DIR, or with one core cannot write,
// logging stays on stdout alone, as the probe's does.
export function configureLogging(env: NodeJS.ProcessEnv = process.env, target: CoreLogger = log): RotatingFile | null {
	const parsed = parseLogLevel(env.LOG_LEVEL);
	target.bootLevel = parsed ?? 'info';
	target.setLevel(target.bootLevel);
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
