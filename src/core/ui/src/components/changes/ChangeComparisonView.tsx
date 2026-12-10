import { useState } from 'react';
import type { ChangeComparison, ComparisonSide, ComparisonSubject } from '@spinwatch/shared';
import { fmtDatetime, useTimeFormat } from '../../hooks/useTimeFormat';
import {
	asleepTrend,
	COVERAGE_COPY,
	kindLabel,
	pct,
	perDay,
	sourceLabel,
	span,
	type Trend,
	wakeTrend,
	windowCopy,
} from './format';

function Delta({ before, after, trend }: { before: string; after: string; trend: Trend }) {
	return (
		<span className={`sw-cmp__delta sw-cmp__delta--${trend}`} data-trend={trend}>
			<span className="sw-cmp__before">{before}</span>
			<span className="sw-cmp__arrow" aria-hidden="true">
				→
			</span>
			<span className="sw-sr">to</span>
			<span className="sw-cmp__after">{after}</span>
		</span>
	);
}

const observed = (s: ComparisonSide) => span(s.covered_seconds);
const gap = (s: ComparisonSide) => s.to - s.from - s.covered_seconds;
// Under a few polls of silence is the edge of the data, not a gap worth naming.
const NOTABLE_GAP_SECONDS = 600;

function SubjectRow({ s, selected, onSelect }: { s: ComparisonSubject; selected: boolean; onSelect: () => void }) {
	const gaps = gap(s.before) + gap(s.after);
	return (
		<tr className={`sw-cmp__row sw-cmp__row--${s.kind}${selected ? ' is-selected' : ''}`} data-subject={s.name}>
			<td>
				<button type="button" className="sw-cmp__subject" aria-pressed={selected} onClick={onSelect}>
					{s.kind === 'pool' ? `Pool ${s.name}` : s.name}
				</button>
			</td>
			<td
				className="sw-table__num"
				data-col="asleep"
				title={
					s.before.asleep_share === null || s.after.asleep_share === null
						? 'Unknown where a member’s power state could not be read'
						: undefined
				}
			>
				<Delta
					before={pct(s.before.asleep_share)}
					after={pct(s.after.asleep_share)}
					trend={asleepTrend(s.before, s.after)}
				/>
			</td>
			<td className="sw-table__num" data-col="wakes">
				<Delta
					before={perDay(s.before.wakes_per_day)}
					after={perDay(s.after.wakes_per_day)}
					trend={wakeTrend(s.before, s.after)}
				/>
			</td>
			<td className="sw-table__num sw-fg-3" data-col="observed">
				{observed(s.before) === observed(s.after) ? (
					`${observed(s.before)} each side`
				) : (
					<Delta before={observed(s.before)} after={observed(s.after)} trend="same" />
				)}
				{gaps >= NOTABLE_GAP_SECONDS && <span className="sw-cmp__gap"> ({span(gaps)} unobserved, left out)</span>}
			</td>
		</tr>
	);
}

function CauseCount({ n }: { n: number | null }) {
	return n === null ? (
		<td className="sw-table__num sw-fg-3" title="None named here, but attribution on this side could have hidden it">
			—
		</td>
	) : (
		<td className="sw-table__num">{n}</td>
	);
}

function Causes({ s }: { s: ComparisonSubject }) {
	const unattributed = s.before.unattributed + s.after.unattributed;
	if (s.causes.length === 0 && unattributed === 0) {
		return <p className="sw-cmp__none">No wakes either side for {s.name}.</p>;
	}
	return (
		<div className="sw-table-wrap">
			<table className="sw-table sw-cmp__causes" aria-label={`Wake causes for ${s.name}`}>
				<thead>
					<tr>
						<th>Wake cause · {s.name}</th>
						<th>Source</th>
						<th className="sw-table__num">Before</th>
						<th className="sw-table__num">After</th>
					</tr>
				</thead>
				<tbody>
					{s.causes.map(c => (
						<tr key={`${c.source}:${c.process}`}>
							<td className="sw-mono">{c.process}</td>
							<td className="sw-fg-3">{c.source}</td>
							<CauseCount n={c.before} />
							<CauseCount n={c.after} />
						</tr>
					))}
					{unattributed > 0 && (
						<tr>
							<td className="sw-fg-3">No cause recorded</td>
							<td />
							<td className="sw-table__num">{s.before.unattributed}</td>
							<td className="sw-table__num">{s.after.unattributed}</td>
						</tr>
					)}
				</tbody>
			</table>
			{s.causes.some(c => c.before === null || c.after === null) && (
				<p className="sw-cmp__none">— None named on that side, but attribution there could have hidden this cause.</p>
			)}
		</div>
	);
}

// The before/after around one change marker. Presentational: ChangeComparisonPanel
// fetches; #426's remedy card can embed either.
export function ChangeComparisonView({ comparison: c }: { comparison: ChangeComparison }) {
	const { hour12 } = useTimeFormat();
	const [selected, setSelected] = useState(0);
	const subject = c.subjects[Math.min(selected, c.subjects.length - 1)];
	return (
		<div className="sw-cmp" data-testid="change-comparison">
			<header className="sw-cmp__head">
				<div className="sw-cmp__title">{c.marker.label}</div>
				<div className="sw-cmp__meta">
					<span>{fmtDatetime(c.marker.at, hour12)}</span>
					{kindLabel(c.marker) && <span>{kindLabel(c.marker)}</span>}
					<span>{sourceLabel(c.marker)}</span>
				</div>
			</header>
			<p className="sw-cmp__window">
				{windowCopy(c)}
				{c.window_seconds > 0 && (
					<>
						{' · '}
						{COVERAGE_COPY[c.coverage]}; gaps are left out, not counted as awake.
					</>
				)}
			</p>
			{c.short && (
				<p className="sw-cmp__warn" role="note">
					Less than a day either side: too short to read a daily rhythm from. Check back later.
				</p>
			)}
			{c.subjects.length > 0 && (
				<>
					<div className="sw-table-wrap">
						<table className="sw-table sw-cmp__table">
							<thead>
								<tr>
									<th>Before → after</th>
									<th className="sw-table__num">Asleep</th>
									<th className="sw-table__num">Wakes / day</th>
									<th className="sw-table__num">Observed</th>
								</tr>
							</thead>
							<tbody>
								{c.subjects.map((s, i) => (
									<SubjectRow
										key={`${s.kind}:${s.disk_id ?? s.pool}`}
										s={s}
										selected={subject === s}
										onSelect={() => setSelected(i)}
									/>
								))}
							</tbody>
						</table>
					</div>
					{c.capture_changed ? (
						<p className="sw-cmp__none">
							Activity capture changed during this window. Wake causes are compared within the same capture method.
						</p>
					) : (
						subject && <Causes s={subject} />
					)}
				</>
			)}
		</div>
	);
}
