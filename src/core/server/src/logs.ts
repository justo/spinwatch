import path from 'node:path';
import { existsSync } from 'node:fs';
import { LOG_SERVICES, type LogLine, type LogService, type LogsPage } from '@spinwatch/shared';
import { CORE_LOG_FILE, LOG_BASE_KEYS, LOG_FILE_BACKUPS } from './log';

// Reads core.log and probe.log together for the Logs page (#34). See the
// `src/logs.ts` row in src/core/server/AGENTS.md.

export type LogQuery = {
	limit: number;
	cursor: LogCursor | null;
	sources: readonly LogService[];
	level: string | null;
	search?: string | null;
};

// Inclusive of `time`, after skipping the first `skip` entries stamped exactly
// then. A bare timestamp cursor loses every same-millisecond entry past a page
// boundary, which core's bursts make common.
export type LogCursor = { time: number; skip: number };

type Order = 'newest' | 'oldest';

const FILE_NAMES: Record<LogService, string> = { core: CORE_LOG_FILE, probe: 'probe.log' };

export function parseLogService(raw: string | null | undefined): LogService | null {
	return (LOG_SERVICES as readonly string[]).includes(raw ?? '') ? (raw as LogService) : null;
}

export function parseLine(line: string, source: LogService): LogLine | null {
	try {
		const e = JSON.parse(line) as Record<string, unknown>;
		const timeMs = new Date(e.time as string).getTime();
		if (!Number.isFinite(timeMs)) return null;
		const attrs = Object.fromEntries(Object.entries(e).filter(([k]) => !LOG_BASE_KEYS.has(k)));
		return {
			time: timeMs,
			level: ((e.level as string) ?? 'INFO').toUpperCase(),
			msg: (e.msg as string) ?? '',
			source,
			...(Object.keys(attrs).length > 0 ? { attrs } : {}),
		};
	} catch {
		return null;
	}
}

export function encodeCursor(cursor: LogCursor): string {
	return `${cursor.time}.${cursor.skip}`;
}

export function decodeCursor(raw: string | null | undefined): LogCursor | null {
	const match = /^(\d+)\.(\d+)$/.exec(raw ?? '');
	if (!match) return null;
	return { time: Number(match[1]), skip: Number(match[2]) };
}

// The older API's exclusive `before`: integer milliseconds make "< T" and
// "<= T-1" the same set.
export function cursorBefore(before: number): LogCursor {
	return { time: before - 1, skip: 0 };
}

export function logFiles(logDir: string, source: LogService, order: Order): string[] {
	const base = path.join(logDir, FILE_NAMES[source]);
	const newest = [base, ...Array.from({ length: LOG_FILE_BACKUPS }, (_, i) => `${base}.${i + 1}`)];
	return (order === 'newest' ? newest : newest.reverse()).filter(f => existsSync(f));
}

type Line = { time: number; source: LogService; raw: string; entry: LogLine | null };

// What a page read may drop before paying for JSON.parse. `keep` must never
// reject a line the parsed filters would accept; it only saves the parse.
type RawFilter = (raw: string) => boolean;

const yieldToEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));

// One source's files, one file in memory at a time. In page reads an
// unparseable line (a torn write at the tail) is dropped; the download keeps it
// in place with the time of the line before it.
class SourceReader {
	private files: string[];
	private lines: Line[] = [];
	private at = 0;
	private lastTime = 0;

	constructor(
		logDir: string,
		private source: LogService,
		private order: Order,
		private keep: RawFilter,
		private keepUnparsed: boolean,
	) {
		this.files = logFiles(logDir, source, order);
	}

	get loaded(): boolean {
		return this.at < this.lines.length;
	}

	get done(): boolean {
		return !this.loaded && this.files.length === 0;
	}

	peek(): Line {
		return this.lines[this.at]!;
	}

	take(): Line {
		return this.lines[this.at++]!;
	}

	async fill(): Promise<void> {
		while (!this.loaded && this.files.length > 0) {
			const text = await Bun.file(this.files.shift()!)
				.text()
				.catch(() => '');
			this.lines = this.parse(text);
			this.at = 0;
		}
	}

	private parse(text: string): Line[] {
		const raws = text.split('\n');
		if (this.order === 'newest') raws.reverse();
		const out: Line[] = [];
		for (const line of raws) {
			const raw = line.trim();
			if (!raw || !this.keep(raw)) continue;
			const entry = parseLine(raw, this.source);
			if (entry) this.lastTime = entry.time;
			else if (!this.keepUnparsed) continue;
			out.push({ time: entry?.time ?? this.lastTime, source: this.source, raw, entry });
		}
		return out;
	}
}

// k-way merge, each reader already in `order`; ties go to the earlier source in
// LOG_SERVICES so a cursor's skip count is stable. `next` is synchronous, so
// the merge never costs a microtask per line.
class Merger {
	private readers: SourceReader[];
	private after: (a: number, b: number) => boolean;
	private started = false;

	constructor(logDir: string, sources: readonly LogService[], order: Order, keep: RawFilter, keepUnparsed: boolean) {
		this.readers = LOG_SERVICES.filter(s => sources.includes(s)).map(
			s => new SourceReader(logDir, s, order, keep, keepUnparsed),
		);
		this.after = order === 'newest' ? (a, b) => a > b : (a, b) => a < b;
	}

	needsFill(): boolean {
		return this.readers.some(r => !r.loaded && !r.done);
	}

	// Yields to the event loop before each file after the first, so a filter
	// over the whole history never holds it for more than one file's parse.
	async fill(): Promise<void> {
		for (const reader of this.readers) {
			if (reader.loaded || reader.done) continue;
			if (this.started) await yieldToEventLoop();
			this.started = true;
			await reader.fill();
		}
	}

	// Null when every reader is exhausted. Call fill() first whenever needsFill().
	next(): Line | null {
		let pick: SourceReader | null = null;
		for (const reader of this.readers) {
			if (!reader.loaded) continue;
			if (!pick || this.after(reader.peek().time, pick.peek().time)) pick = reader;
		}
		return pick ? pick.take() : null;
	}
}

function attrText(value: unknown): string {
	return value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value);
}

export function matchesSearch(entry: LogLine, needle: string): boolean {
	if (entry.msg.toLowerCase().includes(needle)) return true;
	return Object.values(entry.attrs ?? {}).some(v => attrText(v).toLowerCase().includes(needle));
}

// A needle JSON could have escaped (quotes, backslashes, control or non-ASCII
// characters, and `<>&`, which Go may escape) skips the raw check entirely.
const RAW_SAFE_NEEDLE = /^[\x20-\x7e]+$/;
const RAW_UNSAFE_CHARS = /["\\<>&]/;
// Go formats a large float as 1e+06 where JavaScript prints 1000000.
const EXPONENT = /\d[eE][+-]?\d/;

export function rawFilterFor(level: string | null, needle: string | null): RawFilter {
	const checks: RawFilter[] = [];
	if (level) {
		const tagged = new RegExp(`"level":"${level.replace(/[^A-Za-z]/g, '')}"`, 'i');
		// A line with no level parses as INFO.
		checks.push(raw => tagged.test(raw) || (level === 'INFO' && !raw.includes('"level"')));
	}
	if (needle && RAW_SAFE_NEEDLE.test(needle) && !RAW_UNSAFE_CHARS.test(needle)) {
		const numeric = /\d/.test(needle);
		checks.push(raw => raw.toLowerCase().includes(needle) || (numeric && EXPONENT.test(raw)));
	}
	return raw => checks.every(check => check(raw));
}

// Newest-first across both sources' rotated files. Every filter runs here,
// over the whole history, never over a window the client already holds (#96).
export async function readLogEntries(logDir: string, query: LogQuery): Promise<LogsPage> {
	const { limit, cursor, sources } = query;
	const level = query.level?.toUpperCase() ?? null;
	const needle = query.search ? query.search.toLowerCase() : null;
	const merger = new Merger(logDir, sources, 'newest', rawFilterFor(level, needle), false);
	const entries: LogLine[] = [];
	let skipped = 0;
	let hasMore = false;

	for (;;) {
		if (merger.needsFill()) await merger.fill();
		const line = merger.next();
		if (!line) break;
		const entry = line.entry!;
		if (level && entry.level !== level) continue;
		if (needle && !matchesSearch(entry, needle)) continue;
		if (cursor) {
			if (entry.time > cursor.time) continue;
			if (entry.time === cursor.time && skipped < cursor.skip) {
				skipped++;
				continue;
			}
		}
		if (entries.length === limit) {
			hasMore = true;
			break;
		}
		entries.push(entry);
	}

	const last = entries.at(-1);
	let nextCursor: string | null = null;
	if (hasMore && last) {
		const atLast = entries.filter(e => e.time === last.time).length;
		const carried = cursor && cursor.time === last.time ? cursor.skip : 0;
		nextCursor = encodeCursor({ time: last.time, skip: atLast + carried });
	}
	return { entries, has_more: hasMore, next_cursor: nextCursor };
}

export function hasLogFiles(logDir: string, sources: readonly LogService[]): boolean {
	return sources.some(s => logFiles(logDir, s, 'oldest').length > 0);
}

export async function readLogSample(logDir: string, source: LogService, from: number, to: number) {
	const reader = new Merger(logDir, [source], 'newest', () => true, false);
	const entries: LogLine[] = [];
	let recent = 100;
	let earlierWarnings = 100;
	let truncated = false;
	for (;;) {
		if (reader.needsFill()) await reader.fill();
		const line = reader.next();
		if (!line || line.time < from) break;
		if (line.time > to) continue;
		const entry = line.entry!;
		if (recent > 0) {
			recent--;
			entries.push(entry);
		} else if (
			earlierWarnings > 0 &&
			(entry.level === 'WARN' || entry.level === 'WARNING' || entry.level === 'ERROR')
		) {
			earlierWarnings--;
			entries.push(entry);
		} else {
			truncated = true;
			if (earlierWarnings === 0) break;
		}
	}
	return { entries, truncated };
}

const DOWNLOAD_BATCH_LINES = 500;

function tagLine({ raw, source }: Line): string {
	if (!raw.startsWith('{')) return raw;
	const rest = raw.slice(1).trimStart();
	return rest.startsWith('}') ? `{"source":"${source}"}` : `{"source":"${source}",${rest}`;
}

// One source is its files verbatim, oldest first. Several are merged by time,
// each line tagged with the `source` the files themselves leave implicit.
export function logDownloadStream(logDir: string, sources: readonly LogService[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	if (sources.length === 1) {
		const files = logFiles(logDir, sources[0]!, 'oldest');
		return new ReadableStream<Uint8Array>({
			async start(controller) {
				try {
					for (const f of files) {
						const reader = Bun.file(f).stream().getReader();
						for (;;) {
							const { done, value } = await reader.read();
							if (done) break;
							controller.enqueue(value);
						}
					}
					controller.close();
				} catch (e) {
					controller.error(e);
				}
			},
		});
	}
	const merger = new Merger(logDir, sources, 'oldest', () => true, true);
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				let chunk = '';
				for (let n = 0; n < DOWNLOAD_BATCH_LINES; n++) {
					if (merger.needsFill()) await merger.fill();
					const line = merger.next();
					if (!line) {
						if (chunk) controller.enqueue(encoder.encode(chunk));
						controller.close();
						return;
					}
					chunk += `${tagLine(line)}\n`;
				}
				controller.enqueue(encoder.encode(chunk));
			} catch (e) {
				controller.error(e);
			}
		},
	});
}
