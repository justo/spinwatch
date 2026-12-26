import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useBeforeUnload, useLocation, useNavigate } from 'react-router';
import { SYSTEM_CHANGES_KEY, systemChangesEnabled } from '@spinwatch/shared';
import { useTimeFormat } from '../hooks/useTimeFormat';
import { useStore } from '../store';
import { Card } from '../components/ui/Card';
import { Segmented } from '../components/ui/Segmented';
import { RequestError } from '../components/ui/RequestError';
import { ApiKeysCard } from '../components/ApiKeysCard';
import { AccountCard } from '../components/AccountCard';
import { PlatformCard, type KeyState } from '../components/PlatformCard';
import { DatabaseCard } from '../components/DatabaseCard';
import { DiagnosticsCard } from '../components/DiagnosticsCard';
import { PoolsCard } from '../components/PoolsCard';
import { EnhancedTracingCard } from '../components/EnhancedTracingCard';
import { LogLevelCard } from '../components/LogLevelCard';
import { StoredWriteKey } from '../components/remedies/StoredWriteKey';
import { APPLIES_NOW, mergeChange, ReportChangeContext, type VisitChange } from '../components/settings/changes';
import { ChangesPanel } from '../components/settings/ChangesPanel';
import { ConfigToggle } from '../components/settings/ConfigToggle';
import { formatNumber, NUMBER_SETTINGS, type NumberKey } from '../components/settings/numberSettings';
import { NumberRow } from '../components/settings/NumberRow';
import { useSettingsConfig, type UnsavedEdit } from '../components/settings/useSettingsConfig';

const SAVE_TO_APPLY = 'Save to apply';

type Section = { id: string; label: string; numbers: NumberKey[]; cards: string[] };

const SECTIONS: Section[] = [
	{
		id: 'monitoring',
		label: 'Monitoring',
		numbers: ['poll_interval_seconds', 'ping_interval_seconds', 'epc_recheck_hours'],
		cards: ['pools'],
	},
	{
		id: 'attribution',
		label: 'Attribution',
		numbers: ['attribution_window_seconds', 'continuous_sample_interval_seconds', 'session_gap_seconds'],
		cards: ['enhanced-tracing', 'pool-activity'],
	},
	{
		id: 'data',
		label: 'Data',
		numbers: ['retention_days', 'continuous_retention_days', 'platter_io_retention_days'],
		cards: [],
	},
	{ id: 'truenas', label: 'TrueNAS', numbers: [], cards: ['system-patches', 'platform-key'] },
	{ id: 'account', label: 'Account', numbers: [], cards: ['display'] },
	{ id: 'diagnostics', label: 'Diagnostics', numbers: [], cards: ['logging'] },
];

// A hash names a section, a card or a number field. Each opens the section it is in.
function sectionOf(anchor: string): Section {
	return (
		SECTIONS.find(
			s => s.id === anchor || s.cards.includes(anchor) || (s.numbers as readonly string[]).includes(anchor),
		) ?? SECTIONS[0]!
	);
}

export default function Settings() {
	const config = useSettingsConfig();
	const { saved, unsaved, saveNow } = config;
	const { hour12, setHour12 } = useTimeFormat();
	const [connectionRevision, setConnectionRevision] = useState(0);
	const [keyState, setKeyState] = useState<KeyState>('idle');
	const keyPending = keyState !== 'idle';
	useBeforeUnload(
		useCallback(
			(event: BeforeUnloadEvent) => {
				if (keyPending && !useStore.getState().settingsReplaced) event.preventDefault();
			},
			[keyPending],
		),
	);
	const [changes, setChanges] = useState<VisitChange[]>([]);
	const [lastSaved, setLastSaved] = useState<number | null>(null);
	// The edits Enter last left unsaved. Changing or saving them makes a new list, which drops the note.
	const [heldBack, setHeldBack] = useState<UnsavedEdit[] | null>(null);
	const onKeyStateChange = useCallback((state: KeyState) => {
		setKeyState(state);
		// Clearing a key draft must not announce an earlier numeric save again.
		setLastSaved(null);
	}, []);
	const panel = useRef<HTMLElement>(null);
	const nav = useRef<HTMLElement>(null);
	const page = useRef<HTMLDivElement>(null);
	const main = useRef<HTMLDivElement>(null);
	const navigate = useNavigate();
	const { hash, key: visit } = useLocation();
	const anchor = hash.slice(1);
	const active = sectionOf(anchor);
	const ready = saved !== null;

	const report = useCallback((change: VisitChange, source?: 'refresh') => {
		if (!source) setLastSaved(null);
		setChanges(list => {
			if (source === 'refresh' && !list.some(c => c.id === change.id && c.value === change.value)) return list;
			return mergeChange(list, change);
		});
	}, []);

	useEffect(() => {
		if (!anchor) return;
		if (SECTIONS.some(s => s.id === anchor)) {
			nav.current?.scrollIntoView({ block: 'nearest' });
			return;
		}
		const target = document.getElementById(anchor);
		target?.scrollIntoView({ block: 'center' });
		target?.focus({ preventScroll: true });
		// `visit` changes on every navigation, so following the same link twice still lands;
		// `ready` because a number field cannot take focus until its value has loaded.
	}, [anchor, visit, ready]);

	// At high zoom the error can push Save out of view without resizing the bar.
	useEffect(() => {
		const control = document.activeElement;
		if (config.saveError && control && panel.current?.contains(control)) {
			control.scrollIntoView({ block: 'nearest' });
		}
	}, [config.saveError]);

	// The bar grows as changes are listed, and late content pushes rows down: either can hide the
	// control in use. One already scrolled off is left alone, so the page never jumps back to it.
	useEffect(() => {
		const [bar, content] = [panel.current, main.current];
		if (!bar || !content) return;
		let onScreen = false;
		const inUse = () => {
			const control = document.activeElement;
			return control?.matches('.sw-set-main :is(input, button, a[href], [tabindex="0"])') ? control : null;
		};
		const onFocus = () => {
			onScreen = true;
		};
		const onScroll = () => {
			const at = inUse()?.getBoundingClientRect();
			onScreen = !!at && at.bottom > 0 && at.top < window.innerHeight;
		};
		const observer = new ResizeObserver(() => {
			page.current?.style.setProperty('--sw-chg-height', `${bar.offsetHeight}px`);
			const control = inUse();
			if (!control || !onScreen) return;
			const [a, b] = [control.getBoundingClientRect(), bar.getBoundingClientRect()];
			const beside = a.left >= b.right || a.right <= b.left;
			if (a.bottom > (beside ? window.innerHeight : b.top)) control.scrollIntoView({ block: 'nearest' });
		});
		observer.observe(bar);
		observer.observe(content);
		content.addEventListener('focusin', onFocus);
		// Captured, because which ancestor scrolls depends on the screen size.
		window.addEventListener('scroll', onScroll, { capture: true, passive: true });
		return () => {
			observer.disconnect();
			content.removeEventListener('focusin', onFocus);
			window.removeEventListener('scroll', onScroll, { capture: true });
		};
	}, []);

	async function save() {
		if (config.saving || unsaved.length === 0) return;
		const invalid = unsaved.find(e => !e.valid);
		if (invalid) {
			void navigate({ hash: invalid.key }, { replace: true });
			return;
		}
		const fromPanel = panel.current?.contains(document.activeElement);
		const patch = await config.save();
		if (!patch) return;
		const keys = Object.keys(patch) as NumberKey[];
		for (const key of keys) {
			report({
				id: key,
				label: NUMBER_SETTINGS[key].label,
				value: formatNumber(key, patch[key]!),
				anchor: key,
				state: 'saved',
			});
		}
		setLastSaved(keys.length);
		// The Save button is gone by now, and focus would fall back to the page.
		if (fromPanel) panel.current?.focus();
	}

	function discard() {
		if (config.saving) return;
		config.discard();
		setLastSaved(null);
		panel.current?.focus();
	}

	// Enter must not save an edit that is off screen, such as a shorter retention that deletes history.
	function saveOnEnter() {
		if (config.saving) return;
		if (unsaved.every(e => active.numbers.includes(e.key))) {
			void save();
			return;
		}
		setHeldBack(unsaved);
		panel.current?.focus();
	}

	const numbers = (...keys: NumberKey[]) =>
		keys.map(key => (
			<NumberRow
				key={key}
				name={key}
				config={config}
				justSaved={changes.some(c => c.id === key)}
				idle={
					(key === 'continuous_sample_interval_seconds' || key === 'session_gap_seconds') &&
					saved?.continuous_attribution_enabled !== 'true'
				}
				onEnter={saveOnEnter}
			/>
		));

	const section = (id: string, children: ReactNode) => (
		<section
			className="sw-set-section"
			aria-label={SECTIONS.find(s => s.id === id)!.label}
			hidden={active.id !== id}
			data-section={id}
		>
			{children}
		</section>
	);

	return (
		<ReportChangeContext value={report}>
			<div className="sw-settings" ref={page}>
				<nav className="sw-set-nav" aria-label="Settings sections" ref={nav}>
					{SECTIONS.map(s => (
						<Link
							key={s.id}
							to={{ hash: s.id }}
							className={'sw-tab' + (s === active ? ' sw-tab--on' : '')}
							aria-current={s === active ? 'true' : undefined}
						>
							{s.label}
							{(unsaved.some(e => s.numbers.includes(e.key)) || (s.id === 'truenas' && keyPending)) && (
								<span className="sw-unsaved-dot" title="Unsaved changes">
									<span className="sw-visually-hidden">, unsaved changes</span>
								</span>
							)}
						</Link>
					))}
				</nav>

				<div className="sw-set-main" ref={main}>
					{config.loadError && !ready && (
						<RequestError retry={config.retry}>
							Some settings could not be loaded, so they cannot be changed yet: {config.loadError}
						</RequestError>
					)}

					{section(
						'monitoring',
						<>
							<PoolsCard />
							<Card title="Polling" meta={SAVE_TO_APPLY}>
								{numbers('poll_interval_seconds', 'epc_recheck_hours', 'ping_interval_seconds')}
							</Card>
						</>,
					)}

					{section(
						'attribution',
						<>
							<Card title="Wake attribution" meta={SAVE_TO_APPLY}>
								{numbers('attribution_window_seconds')}
							</Card>
							<EnhancedTracingCard />
							<Card title="Pool activity" id="pool-activity" meta="Switch applies immediately · Save the numbers">
								<ConfigToggle
									id="track-pool-activity"
									label="Track pool activity"
									help="Record what keeps each pool busy"
									anchor="pool-activity"
									checked={saved?.continuous_attribution_enabled === 'true'}
									disabled={!ready}
									onChange={v => saveNow('continuous_attribution_enabled', String(v))}
								/>
								{numbers('continuous_sample_interval_seconds', 'session_gap_seconds')}
							</Card>
						</>,
					)}

					{section(
						'data',
						<>
							<Card title="Retention" meta={SAVE_TO_APPLY}>
								{numbers('retention_days', 'continuous_retention_days', 'platter_io_retention_days')}
								<p className="sw-set-help">Older records are deleted once a day and cannot be recovered.</p>
							</Card>
							<DatabaseCard />
						</>,
					)}

					{section(
						'truenas',
						<>
							<PlatformCard
								onKeyStateChange={onKeyStateChange}
								onConnectionChange={() => {
									setLastSaved(null);
									setConnectionRevision(revision => revision + 1);
								}}
							/>
							<Card title="System Patches" id="system-patches" meta={APPLIES_NOW}>
								<ConfigToggle
									id="system-patches"
									label="Show System Patches"
									help="Fixes SpinWatch can apply to the NAS"
									anchor="system-patches"
									checked={!!saved && systemChangesEnabled(saved)}
									disabled={!ready}
									onChange={v => saveNow(SYSTEM_CHANGES_KEY, String(v))}
								/>
								<StoredWriteKey key={connectionRevision} />
							</Card>
						</>,
					)}

					{section(
						'account',
						<>
							<Card title="Display" id="display" meta={APPLIES_NOW}>
								<div className="sw-set-row">
									<div>
										<div className="sw-set-label">Time format</div>
										<div className="sw-set-help">Graphs and event timestamps in this browser</div>
									</div>
									<div className="sw-set-control">
										<Segmented
											label="Time format"
											options={[
												{ key: '12h', label: '12h' },
												{ key: '24h', label: '24h' },
											]}
											value={hour12 ? '12h' : '24h'}
											onChange={v => {
												setHour12(v === '12h');
												report({
													id: 'time-format',
													label: 'Time format',
													value: v,
													anchor: 'display',
													state: 'applied',
												});
											}}
										/>
									</div>
								</div>
							</Card>
							<AccountCard />
							<ApiKeysCard />
						</>,
					)}

					{section(
						'diagnostics',
						<>
							<DiagnosticsCard />
							<LogLevelCard />
						</>,
					)}
				</div>

				<ChangesPanel
					ref={panel}
					unsaved={unsaved}
					keyState={keyState}
					saving={config.saving}
					heldBack={heldBack === unsaved && !config.saving}
					saveError={config.saveError}
					lastSaved={lastSaved}
					changes={changes.filter(c => !unsaved.some(e => e.key === c.id))}
					onSave={() => void save()}
					onDiscard={discard}
					onClear={() => {
						setChanges([]);
						setLastSaved(null);
						panel.current?.focus();
					}}
				/>
			</div>
		</ReportChangeContext>
	);
}
