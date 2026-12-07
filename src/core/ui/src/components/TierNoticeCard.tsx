import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { TierNotice, TierNoticeDisk } from '../api';
import { CloseButton } from './ui/CloseButton';
import { Card } from './ui/Card';
import { ActionError } from './ui/RequestError';

const TIER_WORD: Record<string, string> = {
	spinning: 'spinning',
	low_power: 'low power',
	sleep: 'asleep',
	unreadable: 'unreadable',
	unsupported: 'not supported',
};

const tierWord = (tier: string) => TIER_WORD[tier] ?? tier;

// A version-skewed server or a proxy answering 200 can hand back anything (#254).
function isTierNotice(v: unknown): v is TierNotice {
	if (typeof v !== 'object' || v === null) return false;
	const disks = (v as { disks?: unknown }).disks;
	return (
		Array.isArray(disks) &&
		disks.every(d => typeof d === 'object' && d !== null && Array.isArray((d as { changes?: unknown }).changes))
	);
}

function driveName(disk: TierNoticeDisk): string {
	return disk.label ?? disk.device ?? disk.model ?? `Drive ${disk.diskId}`;
}

// Shown once after an upgrade whose drive database reclassified stored power states (#512).
export function TierNoticeCard() {
	const [notice, setNotice] = useState<TierNotice | null>(null);

	const [dismissFailed, setDismissFailed] = useState(false);
	const [dismissing, setDismissing] = useState(false);

	useEffect(() => {
		api
			.getTierNotice()
			.then(n => setNotice(isTierNotice(n) && n.disks.length > 0 ? n : null))
			.catch(() => {
				// Optional notice: a failed read leaves it hidden.
			});
	}, []);

	const dismiss = useCallback(async () => {
		setDismissing(true);
		setDismissFailed(false);
		try {
			if ((await api.dismissTierNotice()).ok) setNotice(null);
			else setDismissFailed(true);
		} catch {
			setDismissFailed(true);
		} finally {
			setDismissing(false);
		}
	}, []);

	if (!notice) return null;
	const drives = notice.disks.length;

	return (
		<Card
			title="Drive database updated"
			accent
			meta={<CloseButton onClick={dismiss} disabled={dismissing} aria-label="Dismiss" />}
		>
			<div className="sw-kbdigest">
				{dismissFailed && <ActionError>Could not dismiss the drive database notice.</ActionError>}
				<p className="sw-kbdigest__intro">
					{drives} {drives === 1 ? 'drive' : 'drives'} had power states reclassified. History now reads the way new
					readings do.
				</p>
				<ul className="sw-kbdigest__lines">
					{notice.disks.flatMap(disk =>
						disk.changes.map(change => (
							<li
								key={`${disk.diskId}:${change.rawState}:${change.from}:${change.to}`}
								className="sw-kbdigest__line sw-kbdigest__line--good"
							>
								<span className="sw-kbdigest__dot" aria-hidden="true" />
								<span>
									<strong>{driveName(disk)}</strong> · {change.rawState}: {tierWord(change.from)} →{' '}
									{tierWord(change.to)} (
									<strong className="sw-kbdigest__events">{change.readings.toLocaleString()}</strong>{' '}
									{change.readings === 1 ? 'reading' : 'readings'})
								</span>
							</li>
						)),
					)}
				</ul>
			</div>
		</Card>
	);
}
