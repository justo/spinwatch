import { useCallback } from 'react';
import { api } from '../../api';
import { ChangeComparisonView } from './ChangeComparisonView';
import { useRequest } from '../../hooks/useRequest';
import { RequestError } from '../ui/RequestError';

// The comparison for one marker, fetched. The embeddable unit: the Change markers
// page uses it, and #426's remedy card can drop it in with a marker id.
export function ChangeComparisonPanel({ markerId, days }: { markerId: number; days?: number }) {
	const read = useCallback((signal: AbortSignal) => api.getChangeComparison(markerId, days, signal), [markerId, days]);
	const { data, error, retry, pending } = useRequest(read);
	if (error)
		return (
			<RequestError retry={retry} pending={pending}>
				Could not load the comparison.
			</RequestError>
		);
	if (!data) return <div className="sw-sysempty">Loading…</div>;
	return <ChangeComparisonView comparison={data} />;
}
