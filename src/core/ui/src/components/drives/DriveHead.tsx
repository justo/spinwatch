import { Link } from 'react-router';
import { normalizeRawPowerState, vdevSeverity } from '@spinwatch/shared';
import type { PowerNow } from '@spinwatch/shared';
import type { Disk } from '../../api';
import { SleepDriveButton } from '../timeline/SleepDriveButton';
import { fmtDur } from '../timeline/lib/format';
import { vdevRoleLabel } from '../timeline/lib/vdevRole';
import { driveName, stateWord } from './FleetStrip';

export function DriveHead({ disk, now, nowSec }: { disk: Disk; now: PowerNow | null; nowSec: number }) {
	const present = disk.present !== false;
	const st = stateWord(disk.current_tier, present);
	// The live state (SSE) leads; the power fetch's run start only while it agrees.
	const raw = disk.current_raw_state ? normalizeRawPowerState(disk.current_raw_state) : null;
	const since = now?.reading && now.reading === raw ? (now.since ?? disk.last_state_change) : disk.last_state_change;
	const severity = vdevSeverity(disk.vdev_state ?? null);
	const variant = disk.profile.variant;
	const canPark = present && (disk.current_tier === 'spinning' || disk.current_tier === 'low_power');
	return (
		<div className="sw-dd__head">
			<div className="sw-dd__head-main">
				<div className="sw-dd__head-line">
					<h2 className="sw-dd__name">{driveName(disk)}</h2>
					<span className={`sw-dd__state sw-dd__state--${st.key}`}>
						{st.glyph} {st.word}
						{present && raw ? ` · ${raw}` : ''}
						{present && since ? ` · for ${fmtDur((nowSec - since) * 1000)}` : ''}
					</span>
					{disk.vdev_state && (
						<span
							className={`sw-dd__vdev sw-dd__vdev--${severity}`}
							title={`zpool READ ${disk.vdev_read ?? 0} / WRITE ${disk.vdev_write ?? 0} / CKSUM ${disk.vdev_cksum ?? 0}${disk.vdev_note ? ` · ${disk.vdev_note}` : ''}`}
						>
							vdev {disk.vdev_state}
						</span>
					)}
				</div>
				<div className="sw-dd__head-sub">
					{[
						disk.profile.generic ? disk.model : disk.profile.name,
						disk.model && !disk.profile.generic ? disk.model : null,
						variant?.rpm ? `${variant.rpm} rpm` : null,
					]
						.filter(Boolean)
						.join(' · ') || 'unknown model'}
					{' · pool '}
					<span className="sw-fg-1">{disk.pool ?? '—'}</span>
					{disk.pool && vdevRoleLabel(disk) && ` · ${vdevRoleLabel(disk)}`}
				</div>
			</div>
			<div className="sw-dd__actions">
				<Link to="/inspection" className="sw-btn sw-btn--ghost">
					Sleep inspection
				</Link>
				{canPark && <SleepDriveButton diskIds={[disk.id]} />}
			</div>
		</div>
	);
}
