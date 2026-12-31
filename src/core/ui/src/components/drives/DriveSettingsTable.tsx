import { Link } from 'react-router';
import type { Disk } from '../../api';
import { Card } from '../ui/Card';
import { powerPath } from './range';

function standby(value: Disk['hdd_standby']) {
	if (!value) return 'Unknown';
	if (value === 'ALWAYS ON') return 'Always On';
	return /^\d+$/.test(value) ? `${value} min` : value;
}

function byPool(a: Disk, b: Disk) {
	return (
		Number(a.pool === null) - Number(b.pool === null) ||
		(a.pool ?? '').localeCompare(b.pool ?? '') ||
		a.device.localeCompare(b.device, undefined, { numeric: true })
	);
}

export function DriveSettingsTable({ disks }: { disks: Disk[] }) {
	return (
		<Card title="Drive settings" meta="Last reported by TrueNAS" flush>
			<table className="sw-table sw-drvset" aria-label="TrueNAS drive settings">
				<thead>
					<tr>
						<th scope="col">Drive</th>
						<th scope="col">Pool</th>
						<th scope="col">HDD Standby</th>
						<th scope="col">APM</th>
					</tr>
				</thead>
				<tbody>
					{[...disks].sort(byPool).map(d => (
						<tr key={d.id}>
							<th scope="row">
								<Link to={powerPath(d.id)}>{d.device.replace(/^\/dev\//, '')}</Link>
								{d.label && ` ${d.label}`}
								{d.present === false && ' (not reported)'}
							</th>
							<td>{d.pool ?? 'Unknown'}</td>
							<td>{standby(d.hdd_standby)}</td>
							<td>{d.adv_power_mgmt === 'DISABLED' ? 'Disabled' : d.adv_power_mgmt || 'Unknown'}</td>
						</tr>
					))}
				</tbody>
			</table>
			<p className="sw-model__tip">
				Select a drive to see its power history. To change HDD Standby or Advanced Power Management (APM), go to Storage
				→ Disks → Edit in TrueNAS.
			</p>
		</Card>
	);
}
