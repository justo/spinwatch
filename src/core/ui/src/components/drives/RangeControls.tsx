import { type ReactNode, useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation } from 'react-router';
import type { RangeParams } from '../../hooks/useRangeParams';
import { PowerDateForm } from './PowerDateForm';
import { RANGES } from './range';
import './drives.css';

// Render it first in every branch of a page: moving it in the tree drops focus and closes the date form.
export function RangeControls({
	params,
	className,
	children,
}: {
	params: RangeParams;
	className?: string;
	children?: ReactNode;
}) {
	const { fixed, hasDates, range, nowSec, setRange, setDates } = params;
	const location = useLocation();
	const [dateFormKey, setDateFormKey] = useState<string | null>(null);
	const dateFormOpen = dateFormKey === location.key;
	// The shell's slot under the topbar; on a first page load it mounts in the same commit, so look again before paint.
	const [subbar, setSubbar] = useState(() => document.getElementById('sw-subbar'));
	useLayoutEffect(() => {
		if (!subbar) setSubbar(document.getElementById('sw-subbar'));
	}, [subbar]);

	const controls = (
		<div className={`sw-dd__controls${className ? ` ${className}` : ''}`}>
			{children}
			<div className="sw-dd__range">
				<div role="radiogroup" aria-label="Preset time ranges">
					{RANGES.map(r => (
						<button
							key={r.key}
							type="button"
							role="radio"
							aria-checked={!hasDates && r.key === range}
							className={!hasDates && r.key === range ? 'is-on' : undefined}
							onClick={() => {
								setRange(r.key);
								setDateFormKey(null);
							}}
						>
							{r.label}
						</button>
					))}
				</div>
				<button
					type="button"
					aria-expanded={dateFormOpen}
					className={hasDates || dateFormOpen ? 'is-on' : undefined}
					onClick={() => setDateFormKey(dateFormOpen ? null : location.key)}
				>
					Dates
				</button>
			</div>
			{dateFormOpen && (
				<PowerDateForm
					window={fixed}
					now={nowSec}
					onApply={(from, to) => {
						setDates(from, to);
						setDateFormKey(null);
					}}
				/>
			)}
		</div>
	);
	return subbar ? createPortal(controls, subbar) : controls;
}

export const InvalidDates = () => <p role="alert">Choose a valid date range that has started.</p>;
