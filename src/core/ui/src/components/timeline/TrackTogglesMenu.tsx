import { useId, useRef, useState } from 'react';
import { AnchoredPopup } from '../ui/AnchoredPopup';
import { useEscape } from './hooks/useEscape';
import type { NowMarkerStyle } from './NowMarker';
import { useTrackConfig } from './TrackConfigContext';

// Boolean track-visibility rows. `nowMarkerStyle` is not one of these — it picks
// between two presentations rather than turning something off — so it renders as
// its own segmented row below.
const ITEMS: { key: 'showProcessEvents' | 'showPlatterIo'; label: string }[] = [
	{ key: 'showProcessEvents', label: 'process' },
	{ key: 'showPlatterIo', label: 'platter i/o' },
];

const MARKER_STYLES: { key: NowMarkerStyle; label: string }[] = [
	{ key: 'line', label: 'line' },
	{ key: 'caret', label: 'caret' },
];

function GearIcon() {
	return (
		<svg
			width="12"
			height="12"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="2"
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			<circle cx="12" cy="12" r="3" />
			<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
		</svg>
	);
}

// Per-panel track-visibility control. The config is global + persisted (one place
// in the store), so toggling here mirrors across every timeline panel — the gear
// just puts the control where you're looking. Power + axis are always on.
export function TrackTogglesMenu() {
	const [open, setOpen] = useState(false);
	const btn = useRef<HTMLButtonElement>(null);
	const menuId = useId();
	useEscape(open, () => setOpen(false));
	const { tracks, setTrackConfig } = useTrackConfig();

	return (
		<div style={{ position: 'relative', display: 'flex' }} onClick={e => e.stopPropagation()}>
			<button
				ref={btn}
				type="button"
				className="dtp-chip"
				data-on={open ? '1' : undefined}
				aria-haspopup="menu"
				aria-expanded={open}
				aria-controls={open ? menuId : undefined}
				onClick={() => setOpen(o => !o)}
				title="Track options"
				aria-label="Track options"
				style={{ display: 'inline-flex', alignItems: 'center', padding: '3px 6px', color: 'var(--fg-3)' }}
			>
				<GearIcon />
			</button>
			{open && (
				<AnchoredPopup
					anchorRef={btn}
					onClose={() => setOpen(false)}
					align="end"
					id={menuId}
					role="menu"
					aria-label="Track options"
					style={{
						background: 'var(--ink-1)',
						border: 'var(--border-1)',
						borderRadius: 'var(--r-sm)',
						boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
						minWidth: 124,
					}}
				>
					{ITEMS.map(it => {
						const on = tracks[it.key];
						return (
							<button
								key={it.key}
								type="button"
								role="menuitemcheckbox"
								aria-checked={on}
								className="dtp-chip"
								onClick={() => setTrackConfig({ [it.key]: !on })}
								style={{
									display: 'flex',
									width: '100%',
									justifyContent: 'space-between',
									gap: 12,
									border: 0,
									borderRadius: 0,
									background: 'transparent',
								}}
							>
								<span>{it.label}</span>
								<span aria-hidden style={{ color: on ? 'var(--accent)' : 'var(--ink-4)' }}>
									{on ? '✓' : '○'}
								</span>
							</button>
						);
					})}

					{/* Not a visibility toggle — a choice between two ways of drawing the
                live instant, so it reads as a segmented pick rather than a check. */}
					<div
						role="group"
						aria-labelledby={`${menuId}-now`}
						style={{ borderTop: '1px solid var(--ink-3)', padding: '5px 8px 6px' }}
					>
						<div
							id={`${menuId}-now`}
							style={{ fontSize: 9, color: 'var(--fg-3)', letterSpacing: '0.08em', marginBottom: 4 }}
						>
							NOW MARKER
						</div>
						<div style={{ display: 'flex', gap: 4 }}>
							{MARKER_STYLES.map(m => {
								const active = tracks.nowMarkerStyle === m.key;
								return (
									<button
										key={m.key}
										type="button"
										className="dtp-chip"
										role="menuitemradio"
										aria-checked={active}
										onClick={() => setTrackConfig({ nowMarkerStyle: m.key })}
										style={{
											flex: 1,
											padding: '2px 0',
											border: `1px solid ${active ? 'var(--accent)' : 'var(--ink-3)'}`,
											color: active ? 'var(--accent)' : 'var(--fg-3)',
											background: 'transparent',
										}}
									>
										{m.label}
									</button>
								);
							})}
						</div>
					</div>
				</AnchoredPopup>
			)}
		</div>
	);
}
