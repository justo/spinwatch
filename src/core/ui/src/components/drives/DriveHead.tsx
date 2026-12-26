import { Link, useLocation } from 'react-router';
import { normalizeRawPowerState } from '@spinwatch/shared';
import type { PowerNow } from '@spinwatch/shared';
import type { Disk } from '../../api';
import { SleepDriveButton } from '../timeline/SleepDriveButton';
import { fmtDur } from '../timeline/lib/format';
import { vdevRoleLabel } from '../timeline/lib/vdevRole';
import { driveName, stateWord } from './FleetStrip';
import { DRIVE_DATABASE_ID } from './profile';

export function DriveHead({ disk, now, nowSec }: { disk: Disk; now: PowerNow | null; nowSec: number }) {
	const { search } = useLocation();
	const present = disk.present !== false;
	const st = stateWord(disk.current_tier, present);
	// The live state (SSE) leads; the power fetch's run start only while it agrees.
	const raw = disk.current_raw_state ? normalizeRawPowerState(disk.current_raw_state) : null;
	const since = now?.reading && now.reading === raw ? (now.since ?? disk.last_state_change) : disk.last_state_change;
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
				</div>
				<div className="sw-dd__head-sub">
					<Link
						to={{ search, hash: DRIVE_DATABASE_ID }}
						title="Drive database entry"
						// The hash is unchanged on a second click, so the page's own scroll would not run.
						onClick={e => {
							if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey)
								document.getElementById(DRIVE_DATABASE_ID)?.scrollIntoView();
						}}
					>
						{[disk.profile.generic ? null : disk.profile.name, disk.model].filter(Boolean).join(' · ') ||
							'unknown model'}
					</Link>
					{variant?.rpm ? ` · ${variant.rpm} rpm` : ''}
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
