import { useEffect, useState } from 'react';
import { api } from '../api';
import type { LogLine } from '../api';
import { StatPill } from '../components/ui/StatPill';
import { LogViewer, sourceOf, type LevelChip, type SourceChip } from '../components/LogViewer';

const POLL_MS = 10_000;
const POLL_SECONDS = POLL_MS / 1000;
const WINDOW = 2000;
const SEARCH_DEBOUNCE_MS = 250;

export default function Logs() {
	const [entries, setEntries] = useState<LogLine[]>([]);
	const [filter, setFilter] = useState<LevelChip>('ALL');
	const [source, setSource] = useState<SourceChip>('BOTH');
	const [search, setSearch] = useState('');
	const [debouncedSearch, setDebouncedSearch] = useState('');
	const [paused, setPaused] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [nextIn, setNextIn] = useState(POLL_SECONDS);
	// "clear" hides what is on screen; a poll that re-fetched the same lines would otherwise undo it.
	const [clearedThrough, setClearedThrough] = useState<number | null>(null);

	// Debounce the search box so typing fires one server query per pause, not one
	// per keystroke.
	useEffect(() => {
		const id = setTimeout(() => setDebouncedSearch(search), SEARCH_DEBOUNCE_MS);
		return () => clearTimeout(id);
	}, [search]);

	// "clear" is about the live tail; a new query must show its history whole (#96).
	useEffect(() => setClearedThrough(null), [filter, source, debouncedSearch]);

	// Every filter is a server query over the whole rotated history, and its result
	// is shown as-is: refining a loaded window client-side hid old matches (#96).
	useEffect(() => {
		let active = true;
		const needle = debouncedSearch.trim();
		const only = sourceOf(source);
		const load = () =>
			api
				.getLogs({
					limit: WINDOW,
					...(filter !== 'ALL' ? { level: filter } : {}),
					...(only ? { source: only } : {}),
					...(needle ? { search: needle } : {}),
				})
				.then(page => {
					if (active) {
						setEntries(page.entries.slice().reverse());
						setError(null);
					}
				})
				.catch(e => {
					if (active) setError(String(e));
				});

		load();
		if (paused)
			return () => {
				active = false;
			};

		const id = setInterval(() => {
			load();
			setNextIn(POLL_SECONDS);
		}, POLL_MS);
		return () => {
			active = false;
			clearInterval(id);
		};
	}, [filter, source, debouncedSearch, paused]);

	// Countdown to the next poll.
	useEffect(() => {
		if (paused) return;
		setNextIn(POLL_SECONDS);
		const id = setInterval(() => setNextIn(n => (n > 0 ? n - 1 : 0)), 1000);
		return () => clearInterval(id);
	}, [paused]);

	const shown = clearedThrough === null ? entries : entries.filter(l => l.time > clearedThrough);
	const errorCount = shown.filter(l => l.level.toUpperCase() === 'ERROR').length;

	return (
		<div className="prb-logs-page">
			{error && <div className="prb-error">Failed to load logs: {error}</div>}

			<div className="sw-stat-row">
				<StatPill label="POLL COUNT" value="?" />
				<StatPill label="ERRORS · SESSION" value={String(errorCount)} tone={errorCount > 0 ? 'alert' : undefined} />
				<StatPill label="NEXT POLL" value={paused ? '—' : String(nextIn)} unit={paused ? undefined : 's'} />
				<StatPill label="STATUS" value={paused ? 'PAUSED' : 'LIVE'} tone={paused ? 'warn' : 'ok'} />
			</div>

			<LogViewer
				entries={shown}
				filter={filter}
				source={source}
				search={search}
				onFilterChange={setFilter}
				onSourceChange={setSource}
				onSearchChange={setSearch}
				paused={paused}
				onTogglePause={() => setPaused(p => !p)}
				onClear={() => setClearedThrough(entries.reduce((max, l) => Math.max(max, l.time), clearedThrough ?? 0))}
			/>
		</div>
	);
}
