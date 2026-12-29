import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useBeforeUnload, useLocation, useNavigate } from 'react-router';
import { SYSTEM_CHANGES_KEY } from '@spinwatch/shared';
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
import { NotificationsCard } from '../components/NotificationsCard';
import { EnhancedTracingCard } from '../components/EnhancedTracingCard';
import { LogLevelCard } from '../components/LogLevelCard';
import { StoredWriteKey } from '../components/remedies/StoredWriteKey';
import { ChangesPanel } from '../components/settings/ChangesPanel';
import { ConfigToggle } from '../components/settings/ConfigToggle';
import type { NumberKey } from '../components/settings/numberSettings';
import { NumberRow } from '../components/settings/NumberRow';
import { useSettingsConfig } from '../components/settings/useSettingsConfig';

type Section = { id: string; label: string; numbers: NumberKey[]; cards: string[] };

const SECTIONS: Section[] = [
	{
		id: 'monitoring',
		label: 'Monitoring',
		numbers: ['poll_interval_seconds', 'ping_interval_seconds', 'epc_recheck_hours'],
		cards: ['pools', 'notifications'],
	},
	{
		id: 'attribution',
		label: 'Attribution',
		numbers: ['attribution_window_seconds', 'continuous_sample_interval_seconds', 'session_gap_seconds'],
		cards: ['enhanced-tracing', 'io-history'],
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
	const { saved, unsaved, changes } = config;
	const saveRef = useRef<HTMLButtonElement>(null);
	const [connectionRevision, setConnectionRevision] = useState(0);
	const [keyState, setKeyState] = useState<KeyState>('idle');
	const keyPending = keyState !== 'idle';
	const [notificationsUnsaved, setNotificationsUnsaved] = useState(false);
	const separatePending = keyPending || notificationsUnsaved;
	useBeforeUnload(
		useCallback(
			(event: BeforeUnloadEvent) => {
				if (separatePending && !useStore.getState().settingsReplaced) event.preventDefault();
			},
			[separatePending],
		),
	);
	const [lastSaved, setLastSaved] = useState<number | null>(null);
	const onKeyStateChange = useCallback((state: KeyState) => {
		setKeyState(state);
		// Clearing a key draft must not announce an earlier save again.
		setLastSaved(null);
	}, []);
	const onNotificationsUnsaved = useCallback((next: boolean) => {
		setNotificationsUnsaved(next);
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
		const invalid = unsaved.find(e => e.error);
		if (invalid) {
			void navigate({ hash: invalid.key }, { replace: true });
			return;
		}
		const fromPanel = panel.current?.contains(document.activeElement);
		const count = await config.save();
		if (!count) return;
		setLastSaved(count);
		if (count !== unsaved.length) return;
		// The Save button is gone by now, and focus would fall back to the page.
		if (fromPanel) panel.current?.focus();
	}

	function discard() {
		if (config.saving) return;
		config.discard();
		setLastSaved(null);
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
					config.value('continuous_attribution_enabled') !== 'true'
				}
				onEnter={() => saveRef.current?.focus()}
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
						{(unsaved.some(e => sectionOf(e.anchor) === s) ||
							(s.id === 'truenas' && keyPending) ||
							(s.id === 'monitoring' && notificationsUnsaved)) && (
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
						<PoolsCard config={config} />
						<Card title="Polling">
							{numbers('poll_interval_seconds', 'epc_recheck_hours', 'ping_interval_seconds')}
						</Card>
						<NotificationsCard onUnsavedChange={onNotificationsUnsaved} />
					</>,
				)}

				{section(
					'attribution',
					<>
						<Card title="Wake attribution">{numbers('attribution_window_seconds')}</Card>
						<EnhancedTracingCard config={config} />
						<Card title="I/O history" id="io-history">
							<ConfigToggle
								label="Record I/O history"
								help="Log which processes read and write each pool. Wakes are recorded either way."
								checked={config.value('continuous_attribution_enabled') === 'true'}
								disabled={!ready || config.saving}
								onChange={v => config.edit('continuous_attribution_enabled', String(v))}
							/>
							{numbers('continuous_sample_interval_seconds', 'session_gap_seconds')}
						</Card>
					</>,
				)}

				{section(
					'data',
					<>
						<Card title="Retention">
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
						<Card title="System Patches" id="system-patches">
							<ConfigToggle
								label="Show System Patches"
								help="Fixes SpinWatch can apply to the NAS"
								checked={config.value(SYSTEM_CHANGES_KEY) === 'true'}
								disabled={!ready || config.saving}
								onChange={v => config.edit(SYSTEM_CHANGES_KEY, String(v))}
							/>
							<StoredWriteKey key={connectionRevision} />
						</Card>
					</>,
				)}

				{section(
					'account',
					<>
						<Card title="Display" id="display">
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
										value={config.value('time-format')}
										busy={config.saving}
										onChange={v => config.edit('time-format', v)}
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
						<LogLevelCard config={config} />
					</>,
				)}
			</div>

			<ChangesPanel
				ref={panel}
				unsaved={unsaved}
				keyState={keyState}
				notificationsUnsaved={notificationsUnsaved}
				saving={config.saving}
				saveRef={saveRef}
				saveError={config.saveError}
				lastSaved={lastSaved}
				changes={changes}
				onSave={() => void save()}
				onDiscard={discard}
				onClear={() => {
					config.clear();
					setLastSaved(null);
					panel.current?.focus();
				}}
			/>
		</div>
	);
}
