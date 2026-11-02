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

	// Debounce the search box so typing fires one server query per pause, not one
	// per keystroke.
	useEffect(() => {
		const id = setTimeout(() => setDebouncedSearch(search), SEARCH_DEBOUNCE_MS);
		return () => clearTimeout(id);
	}, [search]);

	// Fetch logs (oldest → newest so the freshest line sits at the bottom).
	//  • ALL + BOTH + empty search = live tail: newest N lines of core and probe.
	//  • A level or source chip or a search term drives a server-side query across
	//    the full rotated history, so rare WARN/ERROR lines and old matches are
	//    reachable instead of being filtered out of the loaded window. The server
	//    result is authoritative — no client-side refinement on top (#96).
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

	const errorCount = entries.filter(l => l.level.toUpperCase() === 'ERROR').length;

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
				entries={entries}
				filter={filter}
				source={source}
				search={search}
				onFilterChange={setFilter}
				onSourceChange={setSource}
				onSearchChange={setSearch}
				paused={paused}
				onTogglePause={() => setPaused(p => !p)}
				onClear={() => setEntries([])}
			/>
		</div>
	);
}
