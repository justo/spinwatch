import { useEffect, useState } from 'react';
import type { ChangeComparison } from '@spinwatch/shared';
import { api } from '../../api';
import { ChangeComparisonView } from './ChangeComparisonView';

// The comparison for one marker, fetched. The embeddable unit: the Change markers
// page uses it, and #426's remedy card can drop it in with a marker id.
export function ChangeComparisonPanel({ markerId, days }: { markerId: number; days?: number }) {
	const [data, setData] = useState<{ id: number; comparison: ChangeComparison } | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		const ctrl = new AbortController();
		setError(null);
		api
			.getChangeComparison(markerId, days, ctrl.signal)
			.then(comparison => setData({ id: markerId, comparison }))
			.catch((e: Error) => {
				if (!ctrl.signal.aborted) setError(e.message);
			});
		return () => ctrl.abort();
	}, [markerId, days]);

	if (error) return <div className="sw-sysempty">Could not load the comparison: {error}</div>;
	if (!data || data.id !== markerId) return <div className="sw-sysempty">Loading…</div>;
	return <ChangeComparisonView comparison={data.comparison} />;
}
