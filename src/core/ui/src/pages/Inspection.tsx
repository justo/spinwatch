import { useCallback, useEffect, useState } from 'react';
import type {
	InspectionCheck,
	InspectionDisk,
	InspectionFact,
	InspectionPool,
	InspectionStatus,
	InspectionVerdict,
	SleepInspection,
} from '@spinwatch/shared';
import { Link } from 'react-router';
import { api } from '../api';
import { Badge } from '../components/ui/Badge';
import { fmtDatetime, useTimeFormat } from '../hooks/useTimeFormat';

const ISSUE_URL = 'https://github.com/justo/spinwatch/issues/';

const VERDICT: Record<InspectionVerdict, { label: string; tone: 'warn' | 'ok' | 'info' | 'neutral' }> = {
	flag: { label: 'Costing sleep', tone: 'warn' },
	ok: { label: 'Clear', tone: 'ok' },
	info: { label: 'Info', tone: 'info' },
	unknown: { label: 'Unknown', tone: 'neutral' },
	none: { label: 'Nothing', tone: 'neutral' },
};

const STATUS: Record<InspectionStatus, string | null> = {
	shipped: null,
	not_built: 'not built yet',
	not_planned: 'not planned',
};

const TIER: Record<string, string> = {
	spinning: 'Spinning',
	low_power: 'Low power',
	sleep: 'Asleep',
	unreadable: 'Unreadable',
	unsupported: 'Not supported',
};

// A non-ATA drive (#356) has no power state, so no sleep check can pass or fail on it.
const excluded = (disk: InspectionDisk): boolean => disk.tier === 'unsupported';

function FactList({ facts }: { facts: InspectionFact[] }) {
	return (
		<dl className="sw-insp__facts">
			{facts.map((f, i) => (
				<div key={i} className="sw-insp__fact">
					<dt>{f.label}</dt>
					<dd>{f.value}</dd>
				</div>
			))}
		</dl>
	);
}

// Grouped facts come from different sources and render as separate labelled columns.
function Facts({ facts }: { facts: InspectionFact[] }) {
	if (facts.length === 0) return null;
	if (!facts.some(f => f.group)) return <FactList facts={facts} />;
	const groups = [...new Set(facts.map(f => f.group ?? ''))];
	return (
		<div className="sw-insp__groups">
			{groups.map(g => (
				<section key={g} className="sw-insp__group">
					{g && <h4 className="sw-insp__group-title">{g}</h4>}
					<FactList facts={facts.filter(f => (f.group ?? '') === g)} />
				</section>
			))}
		</div>
	);
}

function CheckRow({ check }: { check: InspectionCheck }) {
	const v = VERDICT[check.verdict];
	const status = STATUS[check.status];
	return (
		<li
			className={`sw-insp__row sw-insp__row--${check.verdict}${check.status !== 'shipped' ? ' is-unbuilt' : ''}`}
			data-check={check.id}
		>
			<details open={check.verdict === 'flag'}>
				<summary className="sw-insp__head">
					<span className="sw-insp__input">{check.input}</span>
					{status && <span className="sw-insp__status">{status}</span>}
					<span className="sw-insp__verdict">
						<Badge tone={v.tone}>{v.label}</Badge>
					</span>
				</summary>
				<div className="sw-insp__body">
					<div className="sw-insp__summary">
						{check.summary}{' '}
						{check.issues.map(n => (
							<a key={n} className="sw-insp__issue" href={`${ISSUE_URL}${n}`} target="_blank" rel="noreferrer">
								#{n}
							</a>
						))}
					</div>
					{check.remedy && (
						<div className="sw-insp__remedy">
							<span className="sw-insp__remedy-title">What to do</span> {check.remedy.text}
							{check.remedy.to && (
								<>
									{' '}
									<Link to={check.remedy.to}>{check.remedy.link ?? check.remedy.to}</Link>
								</>
							)}
						</div>
					)}
					<Facts facts={check.facts} />
					{check.alerts.map((a, i) => (
						<div key={i} className="sw-insp__alert">
							Alert active: {a.title}
						</div>
					))}
				</div>
			</details>
		</li>
	);
}

// Recent changes touching this drive, each opening its before/after (#428).
function DiskChanges({ disk }: { disk: InspectionDisk }) {
	const { hour12 } = useTimeFormat();
	if (disk.changes.length === 0) return null;
	return (
		<div className="sw-insp__changes">
			<span className="sw-insp__changes-title">Before / after</span>
			{disk.changes.map(c => (
				<Link key={c.marker_id} className="sw-insp__change" to={`/markers/${c.marker_id}`}>
					{c.label} <span className="sw-fg-3">· {fmtDatetime(c.at, hour12)}</span>
				</Link>
			))}
		</div>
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
				<div className="sw-insp__summary">
					Power state not supported — excluded from sleep checks.{' '}
					<a className="sw-insp__issue" href={`${ISSUE_URL}355`} target="_blank" rel="noreferrer">
						#355
					</a>
				</div>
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
					<CheckRow key={c.id} check={c} />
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

	const load = useCallback(() => {
		api
			.getInspection()
			.then(d => {
				setData(d);
				setError(null);
			})
			.catch((e: Error) => setError(e.message));
	}, []);
	useEffect(load, [load]);

	return (
		<div className="sw-insp">
			<header className="sw-insp__intro">
				<p className="sw-sysnote">
					Why a pool isn't sleeping and what to change. Anything costing sleep is listed first, biggest cost first, with
					what to do about it. The rest is every other signal SpinWatch reads, including inputs not built yet.
				</p>
				{data && (
					<div className="sw-insp__meta">
						<span>Observed {Math.round(data.coverage_24h * 100)}% of the last 24h</span>
						{!data.recording && <Badge tone="alert">Probe not recording</Badge>}
						<button type="button" className="sw-btn sw-btn--ghost" onClick={load}>
							↻ refresh
						</button>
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
