import { Link } from 'react-router';
import { api } from '../api';
import { RemedyCard } from '../components/RemedyCard';
import { useScrollToHash } from '../hooks/useScrollToHash';
import { RequestError } from '../components/ui/RequestError';
import { useRequest } from '../hooks/useRequest';

// Patches (#425): guided and managed fixes, each with the evidence SpinWatch has seen.
export default function SystemChanges() {
	const { data, error, retry, pending } = useRequest(api.getRemedies);
	useScrollToHash(data?.enabled === true);

	if (error && !data)
		return (
			<RequestError retry={retry} pending={pending}>
				Could not load system patches.
			</RequestError>
		);
	if (!data) return <div className="sw-sysempty">Loading…</div>;
	if (!data.enabled) {
		return (
			<div className="sw-sysempty" data-state="disabled">
				{error && (
					<RequestError retry={retry} pending={pending} stale>
						Could not refresh system patches.
					</RequestError>
				)}
				System Patches are switched off. Turn them back on in <Link to="/settings#system-patches">Settings</Link>.
			</div>
		);
	}
	const remedies = Array.isArray(data.remedies) ? data.remedies : [];
	return (
		<div className="sw-remedies">
			{error && (
				<RequestError retry={retry} pending={pending} stale>
					Could not refresh system patches.
				</RequestError>
			)}
			{remedies.map(r => (
				<RemedyCard key={r.id} remedy={r} onChanged={retry} />
			))}
		</div>
	);
}
