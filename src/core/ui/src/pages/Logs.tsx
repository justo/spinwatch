import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import type { LogLine } from '../api';
import { StatPill } from '../components/ui/StatPill';
import { LogViewer, lineBase, sourceOf, type LevelChip, type SourceChip } from '../components/LogViewer';
import { RequestError } from '../components/ui/RequestError';

const POLL_MS = 10_000;
const POLL_SECONDS = POLL_MS / 1000;
const WINDOW = 2000;
const SEARCH_DEBOUNCE_MS = 250;

export default function Logs() {
	// Tagged with the query that produced them, so "clear" applies only to the query it was pressed on.
	const [fetched, setFetched] = useState<{ query: string; lines: LogLine[] }>({ query: '', lines: [] });
	const [filter, setFilter] = useState<LevelChip>('ALL');
	const [source, setSource] = useState<SourceChip>('BOTH');
	const [search, setSearch] = useState('');
	const [debouncedSearch, setDebouncedSearch] = useState('');
	const [paused, setPaused] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	const [nextIn, setNextIn] = useState(POLL_SECONDS);
	// "clear" hides the lines on screen by identity; a poll that re-fetched them would otherwise undo it.
	const [cleared, setCleared] = useState<{ queries: string[]; counts: Map<string, number> } | null>(null);

	// Debounce the search box so typing fires one server query per pause, not one
	// per keystroke.
	useEffect(() => {
		const id = setTimeout(() => setDebouncedSearch(search), SEARCH_DEBOUNCE_MS);
		return () => clearTimeout(id);
	}, [search]);

	// Every filter is a server query over the whole rotated history, and its result
	// is shown as-is: refining a loaded window client-side hid old matches (#96).
	useEffect(() => {
		let active = true;
		const needle = debouncedSearch.trim();
		const only = sourceOf(source);
		const query = `${filter}|${source}|${needle}`;
		let loading = false;
		const load = async () => {
			if (loading) return;
			loading = true;
			await api
				.getLogs({
					limit: WINDOW,
					...(filter !== 'ALL' ? { level: filter } : {}),
					...(only ? { source: only } : {}),
					...(needle ? { search: needle } : {}),
				})
				.then(page => {
					if (active) {
						setFetched({ query, lines: page.entries.slice().reverse() });
						setError(null);
					}
				})
				.catch(e => {
					if (active) setError(String(e));
				});
			loading = false;
		};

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
	}, [filter, source, debouncedSearch, paused, attempt]);

	// Countdown to the next poll.
	useEffect(() => {
		if (paused) return;
		setNextIn(POLL_SECONDS);
		const id = setInterval(() => setNextIn(n => (n > 0 ? n - 1 : 0)), 1000);
		return () => clearInterval(id);
	}, [paused]);

	const shown = useMemo(() => {
		if (!cleared || !cleared.queries.includes(fetched.query)) return fetched.lines;
		const left = new Map(cleared.counts);
		return fetched.lines.filter(l => {
			const n = left.get(lineBase(l)) ?? 0;
			if (n === 0) return true;
			left.set(lineBase(l), n - 1);
			return false;
		});
	}, [fetched, cleared]);
	const clear = () => {
		const counts = new Map<string, number>();
		for (const l of fetched.lines) counts.set(lineBase(l), (counts.get(lineBase(l)) ?? 0) + 1);
		// Also the query now selected: a clear pressed before its answer lands still holds for it.
		const current = `${filter}|${source}|${debouncedSearch.trim()}`;
		setCleared({ queries: [fetched.query, current], counts });
	};
	const errorCount = shown.filter(l => l.level.toUpperCase() === 'ERROR').length;

	return (
		<div className="prb-logs-page">
			{error && (
				<RequestError retry={() => setAttempt(n => n + 1)} stale={fetched.query !== ''}>
					Failed to load logs: {error}
				</RequestError>
			)}
			{(!error || fetched.query) && (
				<>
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
						onClear={clear}
					/>
				</>
			)}
		</div>
	);
}
