import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { useStore, selectSelectedDetail } from '../../store';
import type { StatCardSetting } from '../../store/dashboardSlice';
import type { NowMarkerStyle } from '../timeline/NowMarker';
import { PRESETS } from '../timeline/lib/timeWindow';
import { Section } from '../identity/sections';
import { Toggle } from '../ui/Toggle';
import { STAT_CARDS } from './statCards';

const MARKER_STYLES: { key: NowMarkerStyle; label: string }[] = [
	{ key: 'line', label: 'Line' },
	{ key: 'caret', label: 'Caret' },
];

const WINDOWS = [...PRESETS].reverse();

export function moveCard(cards: StatCardSetting[], from: number, to: number): StatCardSetting[] {
	if (from === to || to < 0 || to >= cards.length) return cards;
	const next = [...cards];
	const [card] = next.splice(from, 1);
	next.splice(to, 0, card!);
	return next;
}

function Row({ label, help, children }: { label: string; help?: string; children: React.ReactNode }) {
	return (
		<div className="sw-dset-row">
			<div className="sw-dset-text">
				<span className="sw-dset-label">{label}</span>
				{help && <span className="sw-dset-help">{help}</span>}
			</div>
			{children}
		</div>
	);
}

function Segmented<T extends string>({
	label,
	options,
	value,
	onChange,
}: {
	label: string;
	options: { key: T; label: string }[];
	value: T;
	onChange: (v: T) => void;
}) {
	return (
		<div className="sw-dset-seg" role="radiogroup" aria-label={label}>
			{options.map(o => (
				<button
					key={o.key}
					type="button"
					role="radio"
					aria-checked={value === o.key}
					className={'sw-dset-seg-btn' + (value === o.key ? ' is-on' : '')}
					onClick={() => onChange(o.key)}
				>
					{o.label}
				</button>
			))}
		</div>
	);
}

// Drag by the handle (pointer events, so touch works too), or focus it and use the arrow keys.
function CardList({ cards, onChange }: { cards: StatCardSetting[]; onChange: (cards: StatCardSetting[]) => void }) {
	const list = useRef<HTMLOListElement>(null);
	const rows = useRef(new Map<string, HTMLLIElement>());
	const [dragging, setDragging] = useState<{ id: string; pointerId: number } | null>(null);

	const onPointerDown = (e: ReactPointerEvent, id: string) => {
		if (e.button !== 0 || dragging || !list.current) return;
		e.preventDefault();
		// Reordering can move the handle in the DOM, which releases its capture.
		list.current.setPointerCapture(e.pointerId);
		setDragging({ id, pointerId: e.pointerId });
	};
	const onPointerMove = (e: ReactPointerEvent) => {
		if (dragging?.pointerId !== e.pointerId) return;
		const from = cards.findIndex(c => c.id === dragging.id);
		// The dragged card's slot is the number of other cards whose middle is above the pointer.
		const to = cards.filter((c, i) => {
			const r = i === from ? null : rows.current.get(c.id)?.getBoundingClientRect();
			return r != null && e.clientY > r.top + r.height / 2;
		}).length;
		if (to !== from) onChange(moveCard(cards, from, to));
	};
	return (
		<>
			<span id="sw-dset-reorder-help" hidden>
				Drag, or press the up and down arrow keys, to move this card.
			</span>
			<ol
				ref={list}
				className="sw-dset-cards"
				aria-label="Stat cards"
				onPointerMove={onPointerMove}
				onLostPointerCapture={e => {
					if (e.target === e.currentTarget && dragging?.pointerId === e.pointerId) setDragging(null);
				}}
			>
				{cards.map((c, i) => {
					const meta = STAT_CARDS[c.id];
					return (
						<li
							key={c.id}
							ref={el => {
								if (el) rows.current.set(c.id, el);
								else rows.current.delete(c.id);
							}}
							className={'sw-dset-card' + (dragging?.id === c.id ? ' is-dragging' : '') + (c.on ? '' : ' is-off')}
							data-testid={`stat-card-${c.id}`}
						>
							<button
								type="button"
								className="sw-dset-handle"
								aria-label={`Reorder ${meta.name}`}
								aria-describedby="sw-dset-reorder-help"
								onPointerDown={e => onPointerDown(e, c.id)}
								onKeyDown={e => {
									const to = e.key === 'ArrowUp' ? i - 1 : e.key === 'ArrowDown' ? i + 1 : null;
									if (to === null) return;
									e.preventDefault();
									onChange(moveCard(cards, i, to));
								}}
							>
								<span aria-hidden>⋮⋮</span>
							</button>
							<div className="sw-dset-text">
								<span className="sw-dset-label">{meta.name}</span>
								<span className="sw-dset-help">{meta.description}</span>
							</div>
							<Toggle
								checked={c.on}
								label={`Show ${meta.name}`}
								onChange={on => onChange(cards.map(x => (x.id === c.id ? { ...x, on } : x)))}
							/>
						</li>
					);
				})}
			</ol>
		</>
	);
}

export function DashboardSettingsDrawer({ pools }: { pools: { key: string; label: string }[] }) {
	const open = useStore(s => s.dashboardSettingsOpen);
	const setOpen = useStore(s => s.setDashboardSettingsOpen);
	const settings = useStore(s => s.dashboard);
	const setDashboard = useStore(s => s.setDashboard);
	const setTracks = useStore(s => s.setDashboardTracks);
	const detailOpen = useStore(s => selectSelectedDetail(s) !== null);
	const saveFailed = useStore(s => s.dashboardSaveFailed);
	const panelRef = useRef<HTMLElement>(null);
	const returnFocusTo = useRef<HTMLElement | null>(null);

	// One side sheet at a time: a clicked timeline bar takes over from settings.
	useEffect(() => {
		if (detailOpen) setOpen(false);
	}, [detailOpen, setOpen]);
	useEffect(() => () => setOpen(false), [setOpen]);

	useEffect(() => {
		if (!open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') setOpen(false);
		};
		document.addEventListener('keydown', onKey);
		returnFocusTo.current = document.activeElement as HTMLElement | null;
		const panel = panelRef.current;
		panel?.focus();
		return () => {
			document.removeEventListener('keydown', onKey);
			// A click on the scrim has already moved focus to the body.
			const active = document.activeElement;
			if (!active || active === document.body || panel?.contains(active)) returnFocusTo.current?.focus?.();
		};
	}, [open, setOpen]);

	const hidden = new Set(settings.hiddenPools);
	const togglePool = (key: string, on: boolean) =>
		setDashboard({
			hiddenPools: on
				? settings.hiddenPools.filter(p => p !== key)
				: [...settings.hiddenPools.filter(p => p !== key), key],
		});

	return (
		<>
			<div className="sw-drawer-scrim" hidden={!open} onClick={() => setOpen(false)} />
			<aside
				ref={panelRef}
				className={'sw-drawer sw-drawer--settings' + (open ? ' is-open' : '')}
				data-testid="dashboard-settings"
				role="dialog"
				aria-label="Dashboard settings"
				aria-hidden={!open}
				inert={!open}
				tabIndex={-1}
			>
				<header className="sw-drawer-head">
					<div className="sw-drawer-title">
						<span className="sw-drawer-name">Dashboard settings</span>
						{saveFailed ? (
							<span className="sw-drawer-comm sw-dset-unsaved" role="status">
								Not saved to SpinWatch yet. Kept in this browser; sent with your next change or visit.
							</span>
						) : (
							<span className="sw-drawer-comm">Saved to SpinWatch, for every browser</span>
						)}
					</div>
					<button type="button" className="sw-drawer-close" onClick={() => setOpen(false)} aria-label="Close">
						×
					</button>
				</header>
				<div className="sw-drawer-body">
					<Section title="STAT CARDS">
						<CardList cards={settings.cards} onChange={cards => setDashboard({ cards })} />
					</Section>

					<Section title="POOL TIMELINES">
						<Row label="Process track" help="Which processes touched the pool">
							<Toggle
								checked={settings.tracks.showProcessEvents}
								label="Process track"
								onChange={v => setTracks({ showProcessEvents: v })}
							/>
						</Row>
						<Row label="Platter I/O" help="Reads and writes that reached the disks">
							<Toggle
								checked={settings.tracks.showPlatterIo}
								label="Platter I/O"
								onChange={v => setTracks({ showPlatterIo: v })}
							/>
						</Row>
						<Row label="App version markers" help="Show SpinWatch version changes on the timelines">
							<Toggle
								checked={settings.showVersionMarkers}
								label="App version markers"
								onChange={v => setDashboard({ showVersionMarkers: v })}
							/>
						</Row>
						<Row label="Now marker">
							<Segmented
								label="Now marker"
								options={MARKER_STYLES}
								value={settings.tracks.nowMarkerStyle}
								onChange={v => setTracks({ nowMarkerStyle: v })}
							/>
						</Row>
						<Row label="Default window">
							<Segmented
								label="Default window"
								options={WINDOWS}
								value={settings.window}
								onChange={v => setDashboard({ window: v })}
							/>
						</Row>
						<Row label="Expand pools" help="Show member drives when the page opens">
							<Toggle
								checked={settings.expandPools}
								label="Expand pools"
								onChange={v => setDashboard({ expandPools: v })}
							/>
						</Row>
					</Section>

					{pools.length > 0 && (
						<Section title="POOLS SHOWN">
							{pools.map(p => (
								<Row key={p.key} label={p.label}>
									<Toggle
										checked={!hidden.has(p.key)}
										label={`Show ${p.label}`}
										onChange={on => togglePool(p.key, on)}
									/>
								</Row>
							))}
						</Section>
					)}
				</div>
			</aside>
		</>
	);
}

function GearIcon() {
	return (
		<svg
			width="15"
			height="15"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.75"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden
		>
			<circle cx="12" cy="12" r="3" />
			<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
		</svg>
	);
}

export function DashboardSettingsButton() {
	const open = useStore(s => s.dashboardSettingsOpen);
	const setOpen = useStore(s => s.setDashboardSettingsOpen);
	return (
		<button
			type="button"
			className={'sw-gear-btn' + (open ? ' is-on' : '')}
			aria-label="Dashboard settings"
			aria-expanded={open}
			title="Dashboard settings"
			onClick={() => setOpen(!open)}
		>
			<GearIcon />
		</button>
	);
}
