import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import type { SystemChanges as SystemChangesData } from '@spinwatch/shared';
import { api } from '../api';
import { RemedyCard } from '../components/RemedyCard';

// Patches (#425): guided and managed fixes, each with the evidence SpinWatch has seen.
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
				Patches are switched off. Turn them back on in <Link to="/settings">Settings</Link>.
			</div>
		);
	}
	const remedies = Array.isArray(data.remedies) ? data.remedies : [];
	return (
		<div className="sw-remedies">
			<p className="sw-sysnote">
				Changes to the NAS that would let its drives sleep. Each says whether SpinWatch has seen the problem on your
				drives, but the choice is yours. Nothing changes on the NAS unless you do it: follow the steps yourself, or let
				SpinWatch make exactly the change you previewed and confirmed. Either way it can be undone.
			</p>
			{remedies.map(r => (
				<RemedyCard key={r.id} remedy={r} onChanged={load} />
			))}
		</div>
	);
}
