import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { ACTIVE_STATES, type SystemChanges as SystemChangesData } from '@spinwatch/shared';
import { api } from '../api';
import { RemedyCard } from '../components/RemedyCard';

// System changes (#425): fixes SpinWatch offers on evidence. Monitoring stays
// read-only; this page only ever shows steps for the operator to take.
export default function SystemChanges() {
	const [data, setData] = useState<SystemChangesData | null>(null);
	const [error, setError] = useState<string | null>(null);

	const load = useCallback(() => {
		api
			.getRemedies()
			.then(d => {
				setData(d);
				setError(null);
			})
			.catch((e: Error) => setError(e.message));
	}, []);
	useEffect(load, [load]);

	if (error) return <div className="sw-sysempty">Could not load: {error}</div>;
	if (!data) return <div className="sw-sysempty">Loading…</div>;
	if (!data.enabled) {
		return (
			<div className="sw-sysempty" data-state="disabled">
				System changes are switched off. Turn them back on in <Link to="/settings">Settings</Link>.
			</div>
		);
	}
	const remedies = Array.isArray(data.remedies) ? data.remedies : [];
	const shown = (r: (typeof remedies)[number]) =>
		r.offered || ACTIVE_STATES.has(r.status.state) || r.managed.recorded !== null;
	const offered = remedies.filter(shown);
	const rest = remedies.filter(r => !shown(r));
	return (
		<div className="sw-remedies">
			<p className="sw-sysnote">
				Changes to the NAS that would let its drives sleep, each offered only when SpinWatch has measured the problem it
				fixes. Nothing changes on the NAS unless you do it: follow the steps yourself, or let SpinWatch make exactly the
				change you previewed and confirmed. Either way it can be undone.
			</p>
			{offered.length === 0 && (
				<div className="sw-sysempty" data-state="none-offered">
					Nothing is offered right now: no drive shows a problem these fix.
				</div>
			)}
			{offered.map(r => (
				<RemedyCard key={r.id} remedy={r} onChanged={load} />
			))}
			{rest.length > 0 && (
				<details className="sw-remedies__watching">
					<summary>Also watching for ({rest.length})</summary>
					{rest.map(r => (
						<RemedyCard key={r.id} remedy={r} onChanged={load} />
					))}
				</details>
			)}
		</div>
	);
}
