import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api, type CompatCheck, type ProbeCompat } from '../api';

// Poll cadence while the probe is broken. Slow: nothing here changes without an
// operator restarting the probe, and this view is what they stare at while they
// fix it — a tight loop would just churn.
const REFRESH_MS = 15_000;

// useProbeCompat fetches the probe's host-compatibility verdict.
//
// `null` verdict (no report yet, or a probe predating #33) is deliberately not
// an error state: the app renders exactly as it always did.
export function useProbeCompat(): ProbeCompat | null {
	const [compat, setCompat] = useState<ProbeCompat | null>(null);

	useEffect(() => {
		let cancelled = false;
		const load = () => {
			api
				.getProbeCompat()
				.then(c => {
					if (!cancelled) setCompat(c);
				})
				.catch(() => {
					// A failed fetch must not manufacture a verdict — leaving the
					// last known state is the honest fallback.
				});
		};
		load();
		const id = setInterval(load, REFRESH_MS);
		return () => {
			cancelled = true;
			clearInterval(id);
		};
	}, []);

	return compat;
}

function statusTone(status: CompatCheck['status']): string {
	if (status === 'fail') return 'critical';
	if (status === 'warn') return 'warn';
	return 'ok';
}

function CheckRow({ check }: { check: CompatCheck }) {
	return (
		<div className={'sw-compat__row sw-compat__row--' + statusTone(check.status)}>
			<div className="sw-compat__name">{check.name}</div>
			<div className="sw-compat__vals">
				<span className="sw-compat__label">needs</span>
				<span className="sw-compat__req">{check.required || '—'}</span>
				<span className="sw-compat__label">found</span>
				<span className="sw-compat__found">{check.found || 'not found'}</span>
			</div>
			{check.detail && <div className="sw-compat__detail">{check.detail}</div>}
		</div>
	);
}

// CompatCheckList renders a preflight report grouped by severity.
//
// `expandPassing` controls what happens to the checks that are fine. In the
// crisis view they are a one-line reassurance — the operator is here to fix
// something, and ten healthy rows are in the way. On the System page they are
// the content: "which zfs am I actually running" is the question that page
// exists to answer.
export function CompatCheckList({ checks, expandPassing }: { checks: CompatCheck[]; expandPassing?: boolean }) {
	const failed = checks.filter(c => c.status === 'fail');
	const warned = checks.filter(c => c.status === 'warn');
	const passed = checks.filter(c => c.status === 'ok');

	return (
		<>
			{failed.length > 0 && (
				<section className="sw-compat__group">
					<span className="eyebrow">Must fix ({failed.length})</span>
					{failed.map(c => (
						<CheckRow key={c.name} check={c} />
					))}
				</section>
			)}

			{warned.length > 0 && (
				<section className="sw-compat__group">
					<span className="eyebrow">Degraded ({warned.length})</span>
					{warned.map(c => (
						<CheckRow key={c.name} check={c} />
					))}
				</section>
			)}

			{passed.length > 0 && (
				<section className="sw-compat__group">
					<span className="eyebrow">Passing ({passed.length})</span>
					{expandPassing ? (
						passed.map(c => <CheckRow key={c.name} check={c} />)
					) : (
						<div className="sw-compat__passing">{passed.map(c => c.name).join(' · ')}</div>
					)}
				</section>
			)}
		</>
	);
}

// ProbeDiagnostics replaces the dashboard when the probe cannot run.
//
// It exists because the alternative is worse than useless: with the probe in
// diagnostic mode nothing is being recorded, so every chart would render empty
// and look exactly like a NAS whose drives are all asleep and behaving. Showing
// the failed checks instead turns an invisible misconfiguration into a list of
// things to fix.
export function ProbeDiagnostics({ compat }: { compat: ProbeCompat }) {
	return (
		<div className="sw-compat">
			<header className="sw-compat__head">
				<h1 className="sw-compat__title">The probe can&rsquo;t run on this host</h1>
				<p className="sw-compat__lede">
					The probe is up and answering, but it failed its startup checks, so it is recording nothing — no drive states,
					no wakes. Monitoring resumes automatically once these are fixed and the probe is restarted.
				</p>
			</header>

			<CompatCheckList checks={compat.checks} />

			{compat.checks.length === 0 && (
				<div className="sw-compat__bare">The probe reported a failure but no check detail. Its logs will say more.</div>
			)}
		</div>
	);
}

// ProbeDiagnosticsBanner is the compact form for pages that are neither the
// dashboard nor System — both of those already show the full report. Those pages
// stay reachable (the probe log viewer especially, since it is the next place an
// operator looks) but must not imply their data is current.
//
// Details points at /system rather than the dashboard: the dashboard takeover is
// a crisis interception, System is where this state permanently lives. Link, not
// <a>, or the SPA reloads from scratch on a click.
export function ProbeDiagnosticsBanner() {
	return (
		<div className="sw-compat__banner">
			<span className="sw-compat__banner-dot" />
			<span>The probe failed its host checks and is recording nothing. Anything below is historical.</span>
			<Link className="sw-compat__banner-link" to="/system">
				Details
			</Link>
		</div>
	);
}
