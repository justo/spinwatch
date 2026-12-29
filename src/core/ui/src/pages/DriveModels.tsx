import { api, type Disk } from '../api';
import { DriveModelCard } from '../components/drives/DriveModelCard';
import { DriveSettingsTable } from '../components/drives/DriveSettingsTable';
import { driveName } from '../components/drives/FleetStrip';
import '../components/drives/drives.css';
import { RequestError } from '../components/ui/RequestError';
import { useRequest } from '../hooks/useRequest';
import { useScrollToHash } from '../hooks/useScrollToHash';
import { useStore } from '../store';

function byModel(disks: Disk[]): { model: string | null; disks: Disk[] }[] {
	const groups = new Map<string, Disk[]>();
	for (const d of disks) groups.set(d.model ?? '', [...(groups.get(d.model ?? '') ?? []), d]);
	const name = (d: Disk) => (d.profile.generic ? (d.model ?? '') : d.profile.name);
	// Models with no entry have the least to read, so they come last.
	return [...groups]
		.map(([model, members]) => ({
			model: model || null,
			disks: members.sort((a, b) => driveName(a).localeCompare(driveName(b), undefined, { numeric: true })),
		}))
		.sort((a, b) => {
			const [x, y] = [a.disks[0]!, b.disks[0]!];
			return (
				Number(a.model === null) - Number(b.model === null) ||
				Number(x.profile.generic) - Number(y.profile.generic) ||
				name(x).localeCompare(name(y)) ||
				(a.model ?? '').localeCompare(b.model ?? '')
			);
		});
}

// The Drives page: TrueNAS's settings per drive, then the drive database's entry for each model.
export default function DriveModels() {
	const drives = useStore(s => s.drives);
	const loaded = useStore(s => s.lastUpdated !== null);
	const error = useStore(s => s.drivesError);
	const pending = useStore(s => s.drivesPending);
	const models = byModel(Object.values(drives));
	const estimates = useRequest(api.getWattEstimates, { revision: JSON.stringify(models.map(m => m.model)) });
	useScrollToHash(models.length > 0);

	return (
		<div className="sw-models">
			{error && (
				<RequestError retry={() => void useStore.getState().loadDrives()} pending={pending} stale={loaded}>
					{loaded ? 'Could not refresh drives.' : 'Could not load drives.'}
				</RequestError>
			)}
			{estimates.error && models.length > 0 && (
				<RequestError retry={estimates.retry} pending={estimates.pending} stale={!!estimates.data}>
					Could not load wattage estimates.
				</RequestError>
			)}
			{!loaded && !error && <div className="loading">Loading…</div>}
			{loaded && models.length === 0 && <div className="sw-sysempty">No monitored drives yet.</div>}
			{models.length > 0 && <DriveSettingsTable />}
			{models.map(m => (
				<DriveModelCard key={m.model ?? ''} {...m} estimates={estimates.data?.[m.model ?? '']} />
			))}
		</div>
	);
}
