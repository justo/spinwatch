import type { InspectionCheck, InspectionFact, InspectionStatus, InspectionVerdict } from '@spinwatch/shared';
import { Link } from 'react-router';
import { Badge } from '../ui/Badge';

// One Sleep inspection row, shared by the Sleep inspection page and the Drives page.

export const ISSUE_URL = 'https://github.com/justo/spinwatch/issues/';

export const VERDICT: Record<InspectionVerdict, { label: string; tone: 'warn' | 'ok' | 'info' | 'neutral' }> = {
	flag: { label: 'Costing sleep', tone: 'warn' },
	ok: { label: 'Clear', tone: 'ok' },
	info: { label: 'Info', tone: 'info' },
	unknown: { label: 'Unknown', tone: 'neutral' },
	none: { label: 'Nothing', tone: 'neutral' },
};

export const STATUS: Record<InspectionStatus, string | null> = {
	shipped: null,
	not_built: 'not built yet',
	not_planned: 'not planned',
};

export function FactList({ facts }: { facts: InspectionFact[] }) {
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
export function Facts({ facts }: { facts: InspectionFact[] }) {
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

export function CheckRow({ check }: { check: InspectionCheck }) {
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
