import { useEffect, useState } from 'react';
import type { InspectionDisk, InspectionPool, SleepInspection } from '@spinwatch/shared';
import { Link } from 'react-router';
import { api } from '../api';
import { Badge } from '../components/ui/Badge';
import { CheckRow } from '../components/inspection/CheckRow';
import { fmtDatetime, useTimeFormat } from '../hooks/useTimeFormat';
import { useScrollToHash } from '../hooks/useScrollToHash';

const TIER: Record<string, string> = {
	spinning: 'Spinning',
	low_power: 'Low power',
	sleep: 'Asleep',
	unreadable: 'Unreadable',
	unsupported: 'Not supported',
};

// A non-ATA drive (#356) has no power state, so no sleep check can pass or fail on it.
const excluded = (disk: InspectionDisk): boolean => disk.tier === 'unsupported';

// Recent changes touching this drive, newest first, each linking to how sleep
// compared before and after it (#428).
function DiskChanges({ disk }: { disk: InspectionDisk }) {
	const { hour12 } = useTimeFormat();
	if (disk.changes.length === 0) return null;
	return (
		<section className="sw-insp__changes" aria-label={`Recent changes on ${disk.name}`}>
			<h4 className="sw-insp__changes-title">Recent changes</h4>
			<ul className="sw-insp__change-list">
				{disk.changes.map(c => (
					<li key={c.marker_id} className="sw-insp__change">
						<span className="sw-insp__change-label">{c.label}</span>
						<span className="sw-fg-3">{fmtDatetime(c.at, hour12)}</span>
						<Link className="sw-insp__change-link" to={`/markers/${c.marker_id}`}>
							Compare before and after →
						</Link>
					</li>
				))}
			</ul>
		</section>
	);
}

function DiskSection({ disk }: { disk: InspectionDisk }) {
	if (excluded(disk)) {
		return (
			<details className="sw-insp__disk" data-excluded="unsupported" open>
				<summary>
					<span className="sw-insp__diskname">{disk.name}</span>
					{disk.model && <span className="sw-insp__model">{disk.model}</span>}
					<span className="sw-insp__tier">{TIER.unsupported}</span>
				</summary>
				<div className="sw-insp__summary">Power state not supported, so this drive is excluded from sleep checks.</div>
			</details>
		);
	}
	const flags = disk.checks.filter(c => c.verdict === 'flag').length;
	return (
		<details className="sw-insp__disk" open>
			<summary>
				<span className="sw-insp__diskname">{disk.name}</span>
				{disk.model && <span className="sw-insp__model">{disk.model}</span>}
				{disk.tier && <span className="sw-insp__tier">{TIER[disk.tier] ?? disk.tier}</span>}
				{flags > 0 && <Badge tone="warn">{flags} flagged</Badge>}
			</summary>
			<DiskChanges disk={disk} />
			<ul className="sw-insp__list">
				{disk.checks.map(c => (
					<CheckRow key={c.id} check={c} id={`disk-${disk.disk_id}-${c.id}`} />
				))}
			</ul>
		</details>
	);
}

function PoolCard({ pool }: { pool: InspectionPool }) {
	const flags = [...pool.checks, ...pool.disks.filter(d => !excluded(d)).flatMap(d => d.checks)].filter(
		c => c.verdict === 'flag',
	).length;
	return (
		<details className="sw-card sw-insp__pool" open>
			<summary className="sw-card__head">
				<span className="eyebrow">{pool.pool ? `Pool · ${pool.pool}` : 'Drives with no pool'}</span>
				<span className="sw-card__meta">
					<Badge tone={flags > 0 ? 'warn' : 'ok'}>{flags > 0 ? `${flags} flagged` : 'Nothing flagged'}</Badge>
				</span>
			</summary>
			<div className="sw-card__body">
				{pool.checks.length > 0 && (
					<ul className="sw-insp__list">
						{pool.checks.map(c => (
							<CheckRow key={c.id} check={c} />
						))}
					</ul>
				)}
				{pool.disks.map(d => (
					<DiskSection key={d.disk_id} disk={d} />
				))}
			</div>
		</details>
	);
}

// Sleep inspection (#220): every input SpinWatch reads, with what it says now.
// The server puts flagged rows first, each with its remedy (#533).
export default function Inspection() {
	const [data, setData] = useState<SleepInspection | null>(null);
	const [error, setError] = useState<string | null>(null);
	useScrollToHash(data !== null);

	useEffect(() => {
		api
			.getInspection()
			.then(setData)
			.catch((e: Error) => setError(e.message));
	}, []);

	return (
		<div className="sw-insp">
			<header className="sw-insp__intro">
				<p className="sw-sysnote">Why a pool isn't sleeping and what to change. Warnings come first.</p>
				{data && (
					<div className="sw-insp__meta">
						<span>Observed {Math.round(data.coverage_24h * 100)}% of the last 24h</span>
						{!data.recording && <Badge tone="alert">Probe not recording</Badge>}
					</div>
				)}
			</header>
			{error && <div className="sw-sysempty">Could not load: {error}</div>}
			{!data && !error && <div className="sw-sysempty">Loading…</div>}
			{data?.pools.length === 0 && <div className="sw-sysempty">No monitored drives yet.</div>}
			{data?.pools.map(p => (
				<PoolCard key={p.pool} pool={p} />
			))}
		</div>
	);
}
