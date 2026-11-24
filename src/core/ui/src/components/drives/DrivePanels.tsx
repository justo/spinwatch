import { Link } from 'react-router';
import type { InspectionDisk } from '@spinwatch/shared';
import type { Alert, Disk } from '../../api';
import { useTimeFormat } from '../../hooks/useTimeFormat';
import { CheckRow, Facts, ISSUE_URL } from '../inspection/CheckRow';
import { fmtDateTime } from '../timeline/lib/format';
import { fmtWatts } from './range';

// Power configuration is its own panel here, read from the inspection row that carries it.
const POWER_CONFIG = 'power_config';

function Panel({ title, meta, children }: { title: string; meta?: string; children: React.ReactNode }) {
	return (
		<section className="sw-dd__panel">
			<div className="sw-dd__section-head">
				<span className="eyebrow">{title}</span>
				{meta && <span className="sw-fg-3">{meta}</span>}
			</div>
			{children}
		</section>
	);
}

export function InspectionPanel({ inspection, disk }: { inspection: InspectionDisk | null | undefined; disk: Disk }) {
	if (disk.current_tier === 'unsupported') {
		return (
			<Panel title="Sleep inspection">
				<p className="sw-dd__para">
					Power state not supported — excluded from sleep checks.{' '}
					<a href={`${ISSUE_URL}355`} target="_blank" rel="noreferrer">
						#355
					</a>
				</p>
			</Panel>
		);
	}
	if (inspection === undefined)
		return <Panel title="Sleep inspection">{<p className="sw-dd__para sw-fg-3">Loading…</p>}</Panel>;
	const checks = (inspection?.checks ?? []).filter(c => c.id !== POWER_CONFIG);
	const flags = checks.filter(c => c.verdict === 'flag').length;
	return (
		<Panel
			title="Sleep inspection"
			meta={`${flags ? `${flags} flagged · ` : ''}fixed windows (24 h / 7 d), not the page range`}
		>
			{checks.length === 0 ? (
				<p className="sw-dd__para">No checks for this drive.</p>
			) : (
				<ul className="sw-insp__list">
					{checks.map(c => (
						<CheckRow key={c.id} check={c} />
					))}
				</ul>
			)}
			<Link to="/inspection" className="sw-dd__more">
				Pool checks on Sleep inspection →
			</Link>
		</Panel>
	);
}

export function PowerConfigPanel({ inspection }: { inspection: InspectionDisk | null | undefined }) {
	const row = inspection?.checks.find(c => c.id === POWER_CONFIG);
	return (
		<Panel title="Power configuration · as reported" meta="TrueNAS settings beside what the drive reports">
			{row ? (
				<>
					<p className="sw-dd__para">{row.summary}</p>
					<Facts facts={row.facts} />
				</>
			) : (
				<p className="sw-dd__para sw-fg-3">{inspection === undefined ? 'Loading…' : 'Not reported for this drive.'}</p>
			)}
		</Panel>
	);
}

export function IdentityPanel({ disk, createdAt }: { disk: Disk; createdAt: number | null }) {
	const { hour12 } = useTimeFormat();
	const variant = disk.profile.variant;
	const rows: [string, string][] = [
		['Model', disk.model ?? '—'],
		['Serial', disk.serial ?? '—'],
		['Device', disk.device],
		['Drive database', `${disk.profile.name}${disk.profile.generic ? ' (generic)' : ''}`],
		['Wattage source', variant?.source ?? 'none'],
		['First seen', createdAt ? fmtDateTime(createdAt * 1000, hour12) : '—'],
		['Last reported', disk.last_seen_at ? fmtDateTime(disk.last_seen_at * 1000, hour12) : '—'],
		['vdev state', disk.vdev_state ?? 'no reading'],
		['zpool R / W / CKSUM', `${disk.vdev_read ?? 0} / ${disk.vdev_write ?? 0} / ${disk.vdev_cksum ?? 0}`],
	];
	return (
		<Panel title="Identity & health">
			<dl className="sw-insp__facts">
				{rows.map(([l, v]) => (
					<div key={l} className="sw-insp__fact">
						<dt>{l}</dt>
						<dd>{v}</dd>
					</div>
				))}
			</dl>
			{disk.vdev_note && <p className="sw-dd__para">{disk.vdev_note}</p>}
		</Panel>
	);
}

export function AlertsPanel({
	alerts,
	inspection,
}: {
	alerts: Alert[];
	inspection: InspectionDisk | null | undefined;
}) {
	const { hour12 } = useTimeFormat();
	const changes = inspection?.changes ?? [];
	return (
		<Panel title="Alerts & change markers">
			{alerts.length === 0 && changes.length === 0 && (
				<p className="sw-dd__para">No alerts, no change markers on this drive.</p>
			)}
			{alerts.length > 0 && (
				<ul className="sw-dd__alerts">
					{alerts.map(a => (
						<li key={a.id} className={`sw-dd__alert sw-dd__alert--${a.severity}`}>
							<span className="sw-dd__alert-sev">{a.severity}</span>
							<span>
								<b>{a.title}</b>
								{a.detail && <span className="sw-dd__alert-detail"> {a.detail}</span>}
							</span>
						</li>
					))}
				</ul>
			)}
			{changes.length > 0 && (
				<div className="sw-dd__changes">
					{changes.map(c => (
						<Link key={c.marker_id} className="sw-dd__wakechip" to={`/markers/${c.marker_id}`}>
							{c.label} <span className="sw-fg-3">· {fmtDateTime(c.at * 1000, hour12)} · before / after</span>
						</Link>
					))}
				</div>
			)}
		</Panel>
	);
}

export function NotesPanel({ disk }: { disk: Disk }) {
	const p = disk.profile;
	const wattage = p.variant?.wattage ?? {};
	const notes = p.states.filter(s => s.note);
	if (!p.notes && notes.length === 0 && Object.keys(wattage).length === 0) return null;
	return (
		<Panel
			title="Drive database notes"
			meta={`${p.name} · ${p.power_mgmt === 'unknown' ? 'power management unknown' : `${p.power_mgmt.toUpperCase()} power management`}`}
		>
			{p.notes && <p className="sw-dd__para">{p.notes}</p>}
			{notes.length > 0 && (
				<dl className="sw-insp__facts">
					{notes.map(s => (
						<div key={s.state} className="sw-insp__fact">
							<dt>
								{s.state}
								{wattage[s.state] !== undefined ? ` · ${fmtWatts(wattage[s.state]!)}` : ''}
							</dt>
							<dd>{s.note}</dd>
						</div>
					))}
				</dl>
			)}
		</Panel>
	);
}
