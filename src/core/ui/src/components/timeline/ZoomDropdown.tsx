import { useState } from 'react';
import { useEscape } from './hooks/useEscape';
import { PRESETS } from './lib/timeWindow';

export interface ZoomDropdownProps {
	/** Active preset key, or null when the window is a custom (zoomed/panned) span. */
	value: string | null;
	onChange: (key: string) => void;
}

// Range-strip zoom selector (replaces the old toolbar preset chips). A "zoom <LABEL>"
// button opens the preset list; picking one commits to the shared group window via
// onChange. A custom span (value null) shows the neutral "—" label.
export function ZoomDropdown({ value, onChange }: ZoomDropdownProps) {
	const [open, setOpen] = useState(false);
	useEscape(open, () => setOpen(false));
	const active = PRESETS.find(p => p.key === value);
	const label = active ? active.label : '—';

	return (
		<div style={{ position: 'relative' }} onClick={e => e.stopPropagation()}>
			<button
				type="button"
				className="dtp-chip"
				data-on={open ? '1' : undefined}
				aria-haspopup="true"
				aria-expanded={open}
				onClick={() => setOpen(o => !o)}
				style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
			>
				<span style={{ color: 'var(--fg-3)', letterSpacing: '0.08em' }}>zoom</span>
				<span style={{ color: 'var(--fg-1)' }}>{label}</span>
				<svg
					width="8"
					height="8"
					viewBox="0 0 12 12"
					style={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 120ms' }}
				>
					<path
						d="M2.5 4L6 8L9.5 4"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.5"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</svg>
			</button>
			{open && (
				<>
					{/* click-away backdrop */}
					<div style={{ position: 'fixed', inset: 0, zIndex: 39 }} onClick={() => setOpen(false)} />
					<div
						role="listbox"
						style={{
							position: 'absolute',
							right: 0,
							top: 'calc(100% + 4px)',
							zIndex: 40,
							background: 'var(--ink-1)',
							border: 'var(--border-1)',
							borderRadius: 'var(--r-sm)',
							boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
							overflow: 'hidden',
							minWidth: 92,
						}}
					>
						{PRESETS.map(p => (
							<button
								key={p.key}
								type="button"
								className="dtp-chip"
								onClick={() => {
									onChange(p.key);
									setOpen(false);
								}}
								style={{
									display: 'flex',
									width: '100%',
									justifyContent: 'space-between',
									border: 0,
									borderRadius: 0,
									background: value === p.key ? 'var(--ink-3)' : 'transparent',
								}}
							>
								<span>{p.label}</span>
								{value === p.key && <span style={{ color: 'var(--accent)' }}>·</span>}
							</button>
						))}
					</div>
				</>
			)}
		</div>
	);
}
