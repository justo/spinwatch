export function Segmented<T extends string>({
	label,
	options,
	value,
	busy = false,
	onChange,
}: {
	label: string;
	options: { key: T; label: string; title?: string }[];
	value: T;
	// Ignores presses without disabling the buttons, which would drop keyboard focus.
	busy?: boolean;
	onChange: (v: T) => void;
}) {
	return (
		<div className="sw-dset-seg" role="radiogroup" aria-label={label} aria-busy={busy || undefined}>
			{options.map(o => (
				<button
					key={o.key}
					type="button"
					role="radio"
					aria-checked={value === o.key}
					aria-disabled={busy || undefined}
					title={o.title}
					className={'sw-dset-seg-btn' + (value === o.key ? ' is-on' : '')}
					onClick={() => !busy && value !== o.key && onChange(o.key)}
				>
					{o.label}
				</button>
			))}
		</div>
	);
}
