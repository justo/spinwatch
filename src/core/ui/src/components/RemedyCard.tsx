import { useState } from 'react';
import { Link } from 'react-router';
import { ManagedPath } from './remedies/ManagedPath';
import { ACTIVE_STATES, remedyTag, type RemedyArtefact, type RemedyState, type RemedyView } from '@spinwatch/shared';
import { Badge } from './ui/Badge';
import { CopyButton } from './CopyButton';

const STATE: Record<RemedyState, { label: string; tone: 'ok' | 'warn' | 'alert' | 'info' | 'neutral' }> = {
	not_applied: { label: 'Not applied', tone: 'neutral' },
	applied_by_hand: { label: 'Applied by hand', tone: 'ok' },
	applied_by_spinwatch: { label: 'Applied by SpinWatch', tone: 'ok' },
	partial: { label: 'Partly in effect', tone: 'warn' },
	lapsed: { label: 'Lapsed', tone: 'alert' },
	drifted: { label: 'Drifted', tone: 'warn' },
	unknown: { label: 'Status unknown', tone: 'neutral' },
};

function Artefact({ artefact }: { artefact: RemedyArtefact }) {
	if (artefact.kind === 'code') {
		return (
			<section className="sw-remedy__artefact" data-artefact={artefact.id}>
				<header className="sw-remedy__artefact-head">
					<h4>{artefact.title}</h4>
					<CopyButton text={artefact.content} />
				</header>
				<pre className="sw-remedy__code">
					<code>{artefact.content}</code>
				</pre>
			</section>
		);
	}
	return (
		<section className="sw-remedy__artefact" data-artefact={artefact.id}>
			<header className="sw-remedy__artefact-head">
				<h4>{artefact.title}</h4>
			</header>
			<ol className="sw-remedy__steps">
				{artefact.steps.map((s, i) => (
					<li key={i}>
						<span className="sw-remedy__step-text">{s.text}</span>
						{s.value !== undefined && (
							<span className="sw-remedy__step-value">
								<code>{s.value}</code>
								<CopyButton text={s.value} />
							</span>
						)}
					</li>
				))}
			</ol>
		</section>
	);
}

function DoItYourself({ remedy }: { remedy: RemedyView }) {
	const [index, setIndex] = useState(0);
	const diy = remedy.diy!;
	const variant = diy.variants[Math.min(index, diy.variants.length - 1)]!;
	return (
		<>
			<p className="sw-remedy__text">{diy.intro}</p>
			<div className="sw-remedy__host">
				{diy.variants.length > 1 ? (
					<label>
						<span className="sw-remedy__label">Save the script on</span>
						<select className="sw-input" value={index} onChange={e => setIndex(Number(e.target.value))}>
							{diy.variants.map((v, i) => (
								<option key={v.host.path} value={i}>
									{v.host.pool}
								</option>
							))}
						</select>
					</label>
				) : (
					<span className="sw-remedy__label">Script location</span>
				)}
				<code className="sw-remedy__path-value">{variant.host.path}</code>
				<p className={`sw-remedy__text${variant.host.kind === 'placeholder' ? ' sw-remedy__text--warn' : ''}`}>
					{variant.host.reason}
				</p>
			</div>
			{variant.artefacts.map(a => (
				<Artefact key={`${variant.host.path}:${a.id}`} artefact={a} />
			))}
			<details className="sw-remedy__undo">
				<summary>Undo</summary>
				<Artefact artefact={variant.undo} />
			</details>
		</>
	);
}

type PathId = 'diy' | 'managed';
const PATH_TITLE: Record<PathId, string> = { diy: 'Do it yourself', managed: 'SpinWatch managed' };

function Paths({ remedy, onChanged }: { remedy: RemedyView; onChanged: () => void }) {
	const s = remedy.status.state;
	const paths: PathId[] = [];
	if (remedy.diy) paths.push('diy');
	if (remedy.offered || ACTIVE_STATES.has(s) || remedy.managed.recorded) paths.push('managed');
	const ours = s === 'applied_by_spinwatch' || remedy.managed.recorded !== null;
	const [picked, setPicked] = useState<PathId>(ours ? 'managed' : 'diy');
	if (paths.length === 0) return null;
	const current = paths.includes(picked) ? picked : paths[0]!;
	const panel = (p: PathId) =>
		p === 'diy' ? <DoItYourself remedy={remedy} /> : <ManagedPath remedy={remedy} onChanged={onChanged} />;

	if (paths.length === 1) {
		return (
			<div className="sw-remedy__path" data-path={current}>
				<h3 className="sw-remedy__path-title">{PATH_TITLE[current]}</h3>
				{panel(current)}
			</div>
		);
	}
	// Both panels stay mounted so a typed key or a chosen pool survives switching tabs.
	return (
		<div className="sw-remedy__paths">
			<div className="sw-tabs sw-remedy__tabs" role="tablist" aria-label="How to apply it">
				{paths.map(p => (
					<button
						key={p}
						type="button"
						role="tab"
						id={`${remedy.id}-tab-${p}`}
						aria-controls={`${remedy.id}-panel-${p}`}
						aria-selected={p === current}
						className={`sw-tab${p === current ? ' sw-tab--on' : ''}`}
						onClick={() => setPicked(p)}
					>
						{PATH_TITLE[p]}
					</button>
				))}
			</div>
			{paths.map(p => (
				<div
					key={p}
					role="tabpanel"
					id={`${remedy.id}-panel-${p}`}
					aria-labelledby={`${remedy.id}-tab-${p}`}
					className="sw-remedy__path"
					data-path={p}
					hidden={p !== current}
				>
					{panel(p)}
				</div>
			))}
		</div>
	);
}

// An applied fix is named as ours only when both tagged entries are in place;
// otherwise the driver is unloaded by something SpinWatch cannot attribute.
function badgeFor(s: RemedyView['status']): (typeof STATE)[RemedyState] {
	const applied = s.state === 'applied_by_hand' || s.state === 'applied_by_spinwatch';
	if (applied && s.in_effect === false) return { label: 'Awaiting hourly run', tone: 'info' };
	if (applied && !s.confirmed) return { label: 'Temperature checks disabled', tone: 'ok' };
	// A state from a newer server than this bundle reads as unknown rather than breaking the page.
	return STATE[s.state] ?? STATE.unknown;
}

export function RemedyCard({ remedy, onChanged = () => {} }: { remedy: RemedyView; onChanged?: () => void }) {
	const state = badgeFor(remedy.status);
	return (
		<article className={`sw-card sw-remedy${remedy.offered ? ' is-offered' : ''}`} data-remedy={remedy.id}>
			<header className="sw-card__head">
				<span className="eyebrow">{remedy.title}</span>
				<span className="sw-card__meta sw-remedy__badges">
					<Badge tone={remedy.offered ? 'warn' : 'neutral'}>{remedy.offered ? 'Offered' : 'Not offered'}</Badge>
					<Badge tone={state.tone}>{state.label}</Badge>
				</span>
			</header>
			<div className="sw-card__body">
				<p className="sw-remedy__text">{remedy.summary}</p>

				{!remedy.offered && !ACTIVE_STATES.has(remedy.status.state) && (
					<p className="sw-remedy__text sw-remedy__text--dim">{remedy.not_offered}</p>
				)}

				{remedy.evidence.length > 0 && (
					<section className="sw-remedy__section" data-section="why">
						<h3 className="sw-remedy__section-title">Why it is offered</h3>
						<ul className="sw-remedy__evidence">
							{remedy.evidence.map(e => (
								<li key={`${e.kind}:${e.cause ?? ''}:${e.disk_id}`}>
									<span className="sw-remedy__drive">
										{e.disk}
										{e.pool && <span className="sw-remedy__dim"> · {e.pool}</span>}
										{e.model && <span className="sw-remedy__dim"> · {e.model}</span>}
										{e.cause && <span className="sw-remedy__dim"> · {e.cause.replace(/_/g, ' ')}</span>}
									</span>
									<span className="sw-remedy__text">{e.summary}</span>
								</li>
							))}
						</ul>
						<Link className="sw-remedy__more" to="/inspection">
							See the Sleep inspection
						</Link>
					</section>
				)}

				{remedy.offered && (
					<div className="sw-remedy__cols">
						<section className="sw-remedy__section" data-section="changes">
							<h3 className="sw-remedy__section-title">What it changes</h3>
							<ul className="sw-remedy__list">
								{remedy.changes.map(c => (
									<li key={c}>{c}</li>
								))}
							</ul>
						</section>
						<section className="sw-remedy__section" data-section="costs">
							<h3 className="sw-remedy__section-title">What it costs</h3>
							<ul className="sw-remedy__list sw-remedy__list--costs">
								{remedy.costs.map(c => (
									<li key={c}>{c}</li>
								))}
							</ul>
						</section>
					</div>
				)}

				<section className="sw-remedy__status" data-section="status" data-state={remedy.status.state}>
					<p className="sw-remedy__text">{remedy.status.summary}</p>
					{remedy.status.facts.length > 0 && (
						<dl className="sw-remedy__facts">
							{remedy.status.facts.map(f => (
								<div key={f.label}>
									<dt>{f.label}</dt>
									<dd>{f.value}</dd>
								</div>
							))}
						</dl>
					)}
				</section>

				{/* Only while tagged entries exist: an unattributed unload has none to delete (#485). */}
				{(remedy.status.confirmed || remedy.status.state === 'partial' || remedy.managed.recorded) && (
					<p className="sw-remedy__text sw-remedy__text--warn" data-section="outlives">
						Removing the app leaves this fix's entries in TrueNAS, running as root. Undo it first, or delete the entries
						described “{remedyTag(remedy.id)}…” under System › Advanced Settings (Init/Shutdown Scripts and Cron Jobs),
						delete the script file if you saved one, and reboot.
					</p>
				)}

				{remedy.version.note && (
					<p className="sw-remedy__text sw-remedy__text--warn" data-section="version">
						{remedy.version.note}
					</p>
				)}

				<Paths remedy={remedy} onChanged={onChanged} />

				{remedy.links.length > 0 && (
					<p className="sw-remedy__links">
						{remedy.links.map(l => (
							<a key={l.url} href={l.url} target="_blank" rel="noreferrer">
								{l.label}
							</a>
						))}
					</p>
				)}
			</div>
		</article>
	);
}
