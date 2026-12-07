import { useEffect } from 'react';
import { useStore } from '../store';

export function useDriveList() {
	const error = useStore(s => s.drivesError);
	const pending = useStore(s => s.drivesPending);
	const loaded = useStore(s => s.lastUpdated !== null || Object.keys(s.drives).length > 0);
	const retry = useStore(s => s.loadDrives);
	useEffect(() => {
		if (!loaded && !error && !pending) void retry();
	}, [loaded, error, pending, retry]);
	return { error, pending, loaded, retry };
}
