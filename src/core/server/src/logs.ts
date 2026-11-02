import path from 'node:path';
import { existsSync } from 'node:fs';
import { LOG_SERVICES, type LogLine, type LogService, type LogsPage } from '@spinwatch/shared';
import { CORE_LOG_FILE, LOG_FILE_BACKUPS } from './log';

// Reads core.log and probe.log together for the Logs page (#34). See the
// `src/logs.ts` row in src/core/server/CLAUDE.md.

export const LOG_SOURCES = LOG_SERVICES;
export type LogSource = LogService;
export type LogEntry = LogLine;
export type LogPage = LogsPage;

export type LogQuery = {
	limit: number;
	cursor: LogCursor | null;
	sources: readonly LogSource[];
	level: string | null;
	search?: string | null;
};

// Inclusive of `time`, after skipping the first `skip` entries stamped exactly
// then. A bare timestamp cursor loses every same-millisecond entry past a page
// boundary, which core's bursts make common.
export type LogCursor = { time: number; skip: number };

const FILE_NAMES: Record<LogSource, string> = { core: CORE_LOG_FILE, probe: 'probe.log' };

const BASE_KEYS = new Set(['time', 'level', 'msg']);

export function parseLogSource(raw: string | null | undefined): LogSource | null {
	return (LOG_SOURCES as readonly string[]).includes(raw ?? '') ? (raw as LogSource) : null;
}

export function parseLine(line: string, source: LogSource): LogEntry | null {
	try {
		const e = JSON.parse(line) as Record<string, unknown>;
		const timeMs = new Date(e.time as string).getTime();
		if (!Number.isFinite(timeMs)) return null;
		const attrs = Object.fromEntries(Object.entries(e).filter(([k]) => !BASE_KEYS.has(k)));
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

export function logFiles(logDir: string, source: LogSource, order: 'newest' | 'oldest'): string[] {
	const base = path.join(logDir, FILE_NAMES[source]);
	const newest = [base, ...Array.from({ length: LOG_FILE_BACKUPS }, (_, i) => `${base}.${i + 1}`)];
	return (order === 'newest' ? newest : newest.reverse()).filter(f => existsSync(f));
}

type Line = { time: number; source: LogSource; raw: string; entry: LogEntry | null };

// One file in memory at a time. Unparseable lines keep their place by
// borrowing the time of the line before them, which only the download uses.
async function* sourceLines(logDir: string, source: LogSource, order: 'newest' | 'oldest'): AsyncGenerator<Line> {
	let lastTime = 0;
	for (const file of logFiles(logDir, source, order)) {
		const text = await Bun.file(file)
			.text()
			.catch(() => '');
		const lines = text.split('\n');
		if (order === 'newest') lines.reverse();
		for (const raw of lines) {
			const trimmed = raw.trim();
			if (!trimmed) continue;
			const entry = parseLine(trimmed, source);
			if (entry) lastTime = entry.time;
			yield { time: entry?.time ?? lastTime, source, raw: trimmed, entry };
		}
	}
}

// k-way merge of per-source streams that are each already in `order`. Ties go
// to the earlier source in LOG_SOURCES, which keeps a cursor's skip count stable.
async function* mergeLines(
	logDir: string,
	sources: readonly LogSource[],
	order: 'newest' | 'oldest',
): AsyncGenerator<Line> {
	const ordered = LOG_SOURCES.filter(s => sources.includes(s));
	const streams = ordered.map(s => sourceLines(logDir, s, order));
	const heads = await Promise.all(streams.map(s => s.next()));
	const after = (a: number, b: number) => (order === 'newest' ? a > b : a < b);
	for (;;) {
		let pick = -1;
		for (let i = 0; i < heads.length; i++) {
			const head = heads[i]!;
			if (head.done) continue;
			if (pick < 0 || after(head.value.time, (heads[pick]!.value as Line).time)) pick = i;
		}
		if (pick < 0) return;
		yield heads[pick]!.value as Line;
		heads[pick] = await streams[pick]!.next();
	}
}

function matchesSearch(entry: LogEntry, needle: string): boolean {
	if (entry.msg.toLowerCase().includes(needle)) return true;
	if (entry.attrs) {
		for (const v of Object.values(entry.attrs)) {
			if (String(v).toLowerCase().includes(needle)) return true;
		}
	}
	return false;
}

// Newest-first across both sources' rotated files. Every filter runs here,
// over the whole history, never over a window the client already holds (#96).
export async function readLogEntries(logDir: string, query: LogQuery): Promise<LogPage> {
	const { limit, cursor, sources } = query;
	const level = query.level?.toUpperCase() ?? null;
	const needle = query.search ? query.search.toLowerCase() : null;
	const entries: LogEntry[] = [];
	let skipped = 0;
	let hasMore = false;

	for await (const { entry } of mergeLines(logDir, sources, 'newest')) {
		if (!entry) continue;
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

export function hasLogFiles(logDir: string, sources: readonly LogSource[]): boolean {
	return sources.some(s => logFiles(logDir, s, 'oldest').length > 0);
}

const DOWNLOAD_BATCH_LINES = 500;

function tagLine({ raw, source }: Line): string {
	if (!raw.startsWith('{')) return raw;
	const rest = raw.slice(1).trimStart();
	return rest.startsWith('}') ? `{"source":"${source}"}` : `{"source":"${source}",${rest}`;
}

// One source is its files verbatim, oldest first. Several are merged by time,
// each line tagged with the `source` the files themselves leave implicit.
export function logDownloadStream(logDir: string, sources: readonly LogSource[]): ReadableStream<Uint8Array> {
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
	const lines = mergeLines(logDir, sources, 'oldest');
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				let chunk = '';
				for (let n = 0; n < DOWNLOAD_BATCH_LINES; n++) {
					const next = await lines.next();
					if (next.done) {
						if (chunk) controller.enqueue(encoder.encode(chunk));
						controller.close();
						return;
					}
					chunk += `${tagLine(next.value)}\n`;
				}
				controller.enqueue(encoder.encode(chunk));
			} catch (e) {
				controller.error(e);
			}
		},
	});
}
