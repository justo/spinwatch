import { Button } from '../ui/Button';
import { dateKey, parsePowerWindow, shiftDate, type PowerWindow } from './range';
import { useState } from 'react';

export function PowerDateForm({
	window,
	now,
	onApply,
}: {
	window?: PowerWindow;
	now: number;
	onApply: (from: string, to: string) => void;
}) {
	const today = dateKey(now);
	const [from, setFrom] = useState(window ? dateKey(window.from) : today);
	const [through, setThrough] = useState(window ? dateKey(window.to - 1) : today);
	const [error, setError] = useState(false);

	return (
		<form
			className="sw-dd__date-form"
			onSubmit={event => {
				event.preventDefault();
				const to = shiftDate(through, 1);
				const selected = parsePowerWindow(from, to);
				if (!selected || selected.from >= now) {
					setError(true);
					return;
				}
				onApply(from, to);
			}}
		>
			<label>
				From
				<input type="date" required value={from} max={today} onChange={event => setFrom(event.target.value)} />
			</label>
			<label>
				Through
				<input
					type="date"
					required
					value={through}
					min={from}
					max={today}
					onChange={event => setThrough(event.target.value)}
				/>
			</label>
			<Button type="submit" variant="primary">
				Apply
			</Button>
			{error && <span role="alert">Choose a valid date range that has started.</span>}
		</form>
	);
}
