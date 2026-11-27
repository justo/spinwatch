import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import type { LogLine, LogService } from '../api';
import { fmtDatetime, useTimeFormat } from '../hooks/useTimeFormat';

export const LEVEL_CHIPS = ['ALL', 'ERROR', 'WARN', 'INFO', 'DEBUG'] as const;
export type LevelChip = (typeof LEVEL_CHIPS)[number];

export const SOURCE_CHIPS = ['BOTH', 'CORE', 'PROBE'] as const;
export type SourceChip = (typeof SOURCE_CHIPS)[number];

export function sourceOf(chip: SourceChip): LogService | undefined {
	return chip === 'BOTH' ? undefined : (chip.toLowerCase() as LogService);
}

function fmtAttrVal(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(String).join(',')}]`;
	if (v !== null && typeof v === 'object') return JSON.stringify(v);
	return String(v);
}

// Expanded view gets the full, pretty-printed value (multi-line for objects/arrays).
function fmtAttrValFull(v: unknown): string {
	if (v !== null && typeof v === 'object') return JSON.stringify(v, null, 2);
	return String(v);
}

function LogEntry({ item }: { item: LogLine }) {
	const [expanded, setExpanded] = useState(false);
	const { hour12 } = useTimeFormat();
	const lvl = item.level.toLowerCase();
	const attrs = item.attrs ? Object.entries(item.attrs) : [];
	return (
		<div
			className={`prb-log-entry prb-log-entry--${lvl}${expanded ? ' is-expanded' : ''}`}
			onClick={() => setExpanded(e => !e)}
			role="button"
			tabIndex={0}
			onKeyDown={e => {
				if (e.key === 'Enter' || e.key === ' ') {
					e.preventDefault();
					setExpanded(x => !x);
				}
			}}
			aria-expanded={expanded}
		>
			<span className="prb-log-ts">{fmtDatetime(item.time / 1000, hour12)}</span>
			<span className={`prb-log-src prb-log-src--${item.source}`}>{item.source}</span>
			<span className={`prb-log-lvl prb-lvl-${lvl}`}>{item.level.toUpperCase()}</span>
			<span className={`prb-log-msg prb-log-msg--${lvl}`}>
				{item.msg}
				{!expanded && attrs.length > 0 && (
					<span className="prb-log-attrs">
						{attrs.map(([k, v]) => (
							<span key={k} className="prb-log-attr">
								<span className="prb-log-attr-key">{k}</span>={fmtAttrVal(v)}
							</span>
						))}
					</span>
				)}
			</span>
			{expanded && (
				<dl className="prb-log-detail">
					<div className="prb-log-detail-row">
						<dt className="prb-log-detail-key">time (UTC)</dt>
						<dd className="prb-log-detail-val">{new Date(item.time).toISOString()}</dd>
					</div>
					<div className="prb-log-detail-row">
						<dt className="prb-log-detail-key">local time</dt>
						<dd className="prb-log-detail-val">
							{new Date(item.time).toLocaleString([], {
								year: 'numeric',
								month: 'short',
								day: 'numeric',
								hour: '2-digit',
								minute: '2-digit',
								second: '2-digit',
								fractionalSecondDigits: 3,
								hour12,
							})}
						</dd>
					</div>
					<div className="prb-log-detail-row">
						<dt className="prb-log-detail-key">source</dt>
						<dd className="prb-log-detail-val">{item.source}</dd>
					</div>
					<div className="prb-log-detail-row">
						<dt className="prb-log-detail-key">level</dt>
						<dd className="prb-log-detail-val">{item.level.toUpperCase()}</dd>
					</div>
					<div className="prb-log-detail-row">
						<dt className="prb-log-detail-key">msg</dt>
						<dd className="prb-log-detail-val">{item.msg}</dd>
					</div>
					{attrs.map(([k, v]) => (
						<div key={k} className="prb-log-detail-row">
							<dt className="prb-log-detail-key">{k}</dt>
							<dd className="prb-log-detail-val">{fmtAttrValFull(v)}</dd>
						</div>
					))}
				</dl>
			)}
		</div>
	);
}

interface LogViewerProps {
	entries: LogLine[];
	// Level, source and search are owned by the page: they drive the server-side
	// fetch (full rotated history), so the entries handed in are already the
	// authoritative filtered set — this component just renders them.
	filter: LevelChip;
	source: SourceChip;
	search: string;
	onFilterChange: (chip: LevelChip) => void;
	onSourceChange: (chip: SourceChip) => void;
	onSearchChange: (search: string) => void;
	paused: boolean;
	onTogglePause: () => void;
	onClear: () => void;
}

// Keyed by content, not position: once the window is full every index shifts on
// each poll, and an expanded row's state would stick to whatever slid under it (#528).
export function lineBase(item: LogLine): string {
	return `${item.source}|${item.time}|${item.level}|${item.msg}`;
}

export function withKeys(entries: LogLine[]): { key: string; item: LogLine }[] {
	// Duplicates are numbered from the newest end, the end that stays as old lines leave.
	const seen = new Map<string, number>();
	const out = new Array<{ key: string; item: LogLine }>(entries.length);
	for (let i = entries.length - 1; i >= 0; i--) {
		const item = entries[i]!;
		const base = lineBase(item);
		const n = seen.get(base) ?? 0;
		seen.set(base, n + 1);
		out[i] = { key: `${base}|${n}`, item };
	}
	return out;
}

export function LogViewer({
	entries,
	filter,
	source,
	search,
	onFilterChange,
	onSourceChange,
	onSearchChange,
	paused,
	onTogglePause,
	onClear,
}: LogViewerProps) {
	const [autoScroll, setAutoScroll] = useState(true);
	const keyed = useMemo(() => withKeys(entries), [entries]);
	const bodyRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (autoScroll && bodyRef.current) {
			bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
		}
	}, [entries, autoScroll]);

	// Tailing follows the scroll position: off when scrolled up, on again at the bottom.
	const onScroll = () => {
		const el = bodyRef.current;
		if (!el) return;
		const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 4;
		setAutoScroll(atBottom);
	};

	const errorCt = entries.filter(l => l.level.toUpperCase() === 'ERROR').length;
	const warnCt = entries.filter(l => l.level.toUpperCase() === 'WARN').length;

	return (
		<section className="prb-log-card">
			<header className="prb-log-ctrl">
				<div className="prb-chips">
					{LEVEL_CHIPS.map(lv => (
						<button
							key={lv}
							className={`prb-chip prb-chip--${lv.toLowerCase()}${filter === lv ? ' is-on' : ''}`}
							onClick={() => onFilterChange(lv)}
						>
							{lv}
						</button>
					))}
				</div>
				<div className="prb-chips" role="group" aria-label="Source">
					{SOURCE_CHIPS.map(src => (
						<button
							key={src}
							className={`prb-chip prb-chip--src${source === src ? ' is-on' : ''}`}
							aria-pressed={source === src}
							onClick={() => onSourceChange(src)}
						>
							{src}
						</button>
					))}
				</div>
				<input
					className="prb-search"
					type="text"
					placeholder="filter messages…"
					value={search}
					onChange={e => onSearchChange(e.target.value)}
				/>
				<div className="prb-log-ctrl-right">
					{errorCt > 0 && (
						<span className="prb-count prb-count--error">
							{errorCt} error{errorCt !== 1 ? 's' : ''}
						</span>
					)}
					{warnCt > 0 && (
						<span className="prb-count prb-count--warn">
							{warnCt} warn{warnCt !== 1 ? 's' : ''}
						</span>
					)}
					<span className="prb-divider" />
					<button className="sw-btn sw-btn--ghost prb-ctrl-btn" onClick={() => setAutoScroll(a => !a)}>
						↓ {autoScroll ? 'tailing' : 'paused'}
					</button>
					<button className="sw-btn sw-btn--ghost prb-ctrl-btn" onClick={onTogglePause}>
						{paused ? '▶ resume' : '⏸ pause'}
					</button>
					<button className="sw-btn sw-btn--ghost prb-ctrl-btn" onClick={onClear}>
						clear
					</button>
					<a className="sw-btn sw-btn--ghost prb-ctrl-btn" href={api.logsDownloadUrl(sourceOf(source))} download>
						↓ download
					</a>
				</div>
			</header>

			<div ref={bodyRef} className="prb-log-body" onScroll={onScroll}>
				{keyed.map(({ key, item }) => (
					<LogEntry key={key} item={item} />
				))}
				<div className="prb-cursor-row">{!paused && <span className="prb-cursor" />}</div>
			</div>

			<footer className="prb-log-foot">
				<span className="eyebrow">{entries.length} lines</span>
				{source !== 'BOTH' && <span className="eyebrow prb-foot-dim">source: {source}</span>}
				{filter !== 'ALL' && <span className="eyebrow prb-foot-dim">level: {filter}</span>}
				{search && <span className="eyebrow prb-foot-dim">"{search}"</span>}
			</footer>
		</section>
	);
}
