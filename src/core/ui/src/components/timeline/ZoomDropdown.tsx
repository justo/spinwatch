import { useId, useRef, useState } from 'react';
import { AnchoredPopup } from '../ui/AnchoredPopup';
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
	const btn = useRef<HTMLButtonElement>(null);
	const menuId = useId();
	useEscape(open, () => setOpen(false));
	const active = PRESETS.find(p => p.key === value);
	const label = active ? active.label : '—';

	return (
		<div style={{ position: 'relative' }} onClick={e => e.stopPropagation()}>
			<button
				ref={btn}
				type="button"
				className="dtp-chip"
				data-on={open ? '1' : undefined}
				aria-haspopup="menu"
				aria-expanded={open}
				aria-controls={open ? menuId : undefined}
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
				<AnchoredPopup
					anchorRef={btn}
					onClose={() => setOpen(false)}
					align="end"
					id={menuId}
					role="menu"
					aria-label="Zoom"
					style={{
						background: 'var(--ink-1)',
						border: 'var(--border-1)',
						borderRadius: 'var(--r-sm)',
						boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
						minWidth: 92,
					}}
				>
					{PRESETS.map(p => (
						<button
							key={p.key}
							type="button"
							role="menuitemradio"
							aria-checked={value === p.key}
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
							{value === p.key && (
								<span aria-hidden style={{ color: 'var(--accent)' }}>
									·
								</span>
							)}
						</button>
					))}
				</AnchoredPopup>
			)}
		</div>
	);
}
