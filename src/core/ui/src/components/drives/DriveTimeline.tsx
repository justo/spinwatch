import { type ReactNode, useRef, useState } from 'react';
import { Link } from 'react-router';
import { scheduledLabel, isTxgWriterSource, type DrivePower, type PowerBin } from '@spinwatch/shared';
import type { WakeEvent } from '../../api';
import { useTimeFormat } from '../../hooks/useTimeFormat';
import { fmtClock, fmtDay, fmtDur } from '../timeline/lib/format';
import {
	type ActivitySpan,
	axisTicks,
	binAt,
	busyPath,
	unknownIn,
	binSpan,
	type ColumnKey,
	columnPaths,
	DRAW_H,
	drawPaths,
	drawScale,
	labelYs,
	levelLines,
	pricedState,
	processLanes,
} from './geometry';
import { type DriveRange, fmtPct, rangeLabel } from './range';
import { InfoPopover } from '../ui/InfoPopover';

function wakeLabel(w: WakeEvent) {
	const observed = wakeEvidenceLabel(w);
	return w.scheduled?.running ? `${observed} · ${scheduledLabel(w.scheduled)}` : observed;
}

function wakeEvidenceLabel(w: WakeEvent) {
	const cause = w.possible_cause;
	if (cause && !cause.schedule_only) return cause.name;
	const name = w.waker_process ?? (w.attribution_status === 'unavailable' ? 'Capture unavailable' : 'Unknown cause');
	if (
		isTxgWriterSource(w.attribution_source) &&
		w.waker_ties?.length &&
		w.waker_ties.every(t => isTxgWriterSource(t.source))
	) {
		return `${name} · write (with ${w.waker_ties.map(t => t.process_name).join(', ')})`;
	}
	const names = [name, ...(w.waker_ties ?? []).map(t => t.process_name)].join(' or ');
	if (w.waker_ties?.some(t => t.source !== w.attribution_source)) return names;
	switch (w.attribution_source) {
		case 'disk_read':
			return names + ' · read';
		case 'txg_candidate':
		case 'txg_writer':
			return names + ' · write';
		default:
			return names;
	}
}

const POWER_H = 22;
const ACTIVITY_H = 22;
const LANE_H = 10;
const LANE_COLORS = ['#c08cff', '#ffb35c', '#5ee6a8', '#8aa3d6'];
function noFigure(l: { state: string; guess: number | null; estimate_basis?: string }): string {
	const where =
		l.guess !== null
			? `Drawn at about ${l.guess.toFixed(1)} W, ${l.estimate_basis ?? 'from typical-drive wattage.'}`
			: `Placed by order among the known levels; the drive database has too few ${l.state} figures to estimate one.`;
	const priced =
		l.state === 'ACTIVE'
			? 'Busy time is still priced at idle, so the draw shown is a lower bound.'
			: `Time in ${l.state} is left out of energy totals.`;
	return `No datasheet figure for ${l.state} on this drive. ${where} ${priced}`;
}

const binTime = (b: PowerBin, range: DriveRange, hour12: boolean) =>
	range === 'day' ? fmtClock(b.from * 1000, hour12) : fmtDay(b.from * 1000);

function Readout({
	bin: b,
	range,
	hour12,
	unknown,
}: {
	bin: PowerBin;
	range: DriveRange;
	hour12: boolean;
	unknown: string[];
}) {
	const span = binSpan(b) || 1;
	const s = b.seconds;
	const parts = [
		binTime(b, range, hour12),
		b.avg_w === null ? 'no estimate' : `${b.avg_w.toFixed(2)} W est.`,
		s.standby > 0 && b.no_standby_avg_w !== null ? `${b.no_standby_avg_w.toFixed(2)} W without standby` : null,
		`standby ${fmtPct(s.standby / span)}`,
		s.low_power > 0 ? `low power ${fmtPct(s.low_power / span)}` : null,
		`disk busy ${fmtDur(s.busy * 1000)}`,
		s.unobserved > 0 ? `unobserved ${fmtPct(s.unobserved / span)}` : null,
		b.wakes ? `${b.wakes} wake${b.wakes === 1 ? '' : 's'}` : null,
	].filter(Boolean);
	return (
		<span>
			{parts.join(' · ')}
			{unknown.length > 0 && (
				<span className="sw-dd__warm"> · line placed using ? W for {unknown.join(', ')}: position, not watts</span>
			)}
		</span>
	);
}

function LevelWatts({
	slot,
	width,
	icon,
	value,
	estimated,
}: {
	slot: boolean;
	width: number;
	icon: ReactNode;
	value: ReactNode;
	estimated: boolean;
}) {
	return (
		<span className="sw-dd__lvw">
			{slot && <span className="sw-dd__lvicon">{icon}</span>}
			<span className={`sw-dd__lvnum${estimated ? ' sw-dd__est-num' : ''}`} style={{ minWidth: `${width}ch` }}>
				{value}
			</span>
		</span>
	);
}

export function DriveTimeline({
	power,
	range,
	wakes,
	activity,
	unsupported,
	windowLabel,
	dayLink,
}: {
	power: DrivePower;
	range: DriveRange;
	wakes: WakeEvent[] | null;
	activity: ActivitySpan[] | null;
	unsupported: boolean;
	windowLabel?: string;
	dayLink?: (seconds: number) => string;
}) {
	const { hour12 } = useTimeFormat();
	const box = { from: power.from, to: power.to };
	const span = Math.max(1, box.to - box.from);
	const bins = power.bins;
	const t = power.totals;
	const max = drawScale(bins, power.levels);
	const lines = levelLines(power.levels, max, pricedState(power.now.reading));
	const paths = drawPaths(bins, box.from, max, lines);
	const traceTypical = !unsupported && power.states.some(r => r.typical);
	const benchmarkTypical =
		!unsupported && bins.some(b => b.seconds.standby > 0 && b.no_standby_avg_w !== null && b.typical?.no_standby);
	const savingsTypical =
		!unsupported && bins.some(b => b.typical?.saved && b.avg_w !== null && (b.no_standby_avg_w ?? 0) > b.avg_w);
	const chartTypical = traceTypical || benchmarkTypical || savingsTypical;
	const labels = labelYs(lines);
	// Every label shares one icon slot and one number width, so the "W"s form a column.
	const iconSlot = lines.some(l => l.watts !== null && l.typical);
	const numCh = Math.max(1, ...lines.map(l => l.watts?.toFixed(2).length ?? 0));
	const columns = columnPaths(bins, box.from, POWER_H);
	const busy = busyPath(bins, box.from, ACTIVITY_H);
	const [hover, setHover] = useState<number | null>(null);
	const [focusedDay, setFocusedDay] = useState<number | null>(null);
	const hovered = hover === null ? null : (bins[hover] ?? null);
	const pick = (e: React.MouseEvent<Element>) => {
		const r = e.currentTarget.getBoundingClientRect();
		const i = binAt(bins, box.from + ((e.clientX - r.left) / Math.max(1, r.width)) * span);
		setHover(i < 0 ? null : i);
	};
	// One readout for every track instead of a tooltip per bin per track. Touch picks
	// on tap and keeps it: a moving touch is a scroll, and a lifted one has "left".
	const touch = useRef(false);
	const track = {
		onPointerDown: (e: React.PointerEvent<Element>) => {
			touch.current = e.pointerType === 'touch';
		},
		onPointerMove: (e: React.PointerEvent<Element>) => {
			if (e.pointerType !== 'touch') pick(e);
		},
		onPointerLeave: (e: React.PointerEvent<Element>) => {
			if (e.pointerType !== 'touch') setHover(null);
		},
		onClick: (e: React.MouseEvent<Element>) => {
			if (touch.current) pick(e);
		},
	};
	const lanes = activity ? processLanes(activity, box) : [];
	const day = range === 'day';
	// Past ~5.5 years of history the server bins All time by week instead of day.
	const weekly = !day && bins.some(bin => binSpan(bin) > 3 * 86_400);
	const linkDays = weekly ? undefined : dayLink;
	const ticks = axisTicks(box, day ? 6 : 5);
	const observed = t.observed_seconds + t.unobserved_seconds;
	const standbyShare = observed > 0 ? t.standby_seconds / Math.max(1, t.observed_seconds) : null;
	const pct = (sec: number) => `${((sec - box.from) / span) * 100}%`;

	return (
		<div className="sw-dd__timeline">
			<div className="sw-dd__bar">
				<div className="sw-dd__bar-title">
					<span className="eyebrow">
						Timeline · {windowLabel ?? rangeLabel(range, box.from)} ·{' '}
						{day ? '1-min bins' : weekly ? 'weekly bins' : 'daily bins'}
					</span>
				</div>
				<div className="sw-dd__bar-stats">
					<span>
						standby <b>{fmtPct(standbyShare)}</b>
					</span>
					<span>
						wakes <b className={t.wakes > 24 ? 'is-warn' : undefined}>{t.wakes}</b>
					</span>
					<span>
						longest standby <b>{t.longest_standby_seconds === null ? '—' : fmtDur(t.longest_standby_seconds * 1000)}</b>
					</span>
				</div>
			</div>

			<div className="sw-dd__grid">
				<span className="sw-dd__label">WAKES</span>
				<div className="sw-dd__wakes" role="img" aria-label={`${t.wakes} wakes`}>
					{day && wakes
						? wakes.map(w => (
								<span
									key={w.id}
									className="sw-dd__wake"
									style={{ left: pct(w.woken_at) }}
									title={`${fmtClock(w.woken_at * 1000, hour12)} · ${wakeLabel(w)}`}
								/>
							))
						: bins
								.filter(b => b.wakes > 0)
								.map(b => (
									<span
										key={b.from}
										className="sw-dd__wake"
										style={{
											left: pct((b.from + b.to) / 2),
											width: Math.min(12, 4 + b.wakes),
											height: Math.min(12, 4 + b.wakes),
										}}
										title={`${fmtDay(b.from * 1000)} · ${b.wakes} wake${b.wakes === 1 ? '' : 's'}`}
									/>
								))}
				</div>
				<span className="sw-dd__note">{t.wakes ? `${t.wakes} in range` : 'none'}</span>

				<span className="sw-dd__label">STATE</span>
				<svg
					className="sw-dd__track"
					viewBox={`0 0 ${span} ${POWER_H}`}
					preserveAspectRatio="none"
					height={POWER_H}
					role="img"
					aria-label={`Power state, standby ${fmtPct(standbyShare)}`}
					{...track}
				>
					{(Object.keys(columns) as ColumnKey[]).map(k => (
						<path key={k} className={`sw-dd__p--${k}`} d={columns[k]} />
					))}
				</svg>
				<span className="sw-dd__note">
					{day ? 'state share / min' : weekly ? 'state share / week' : 'state share / day'}
				</span>

				<span className="sw-dd__label sw-dd__label--top">DRAW</span>
				<div
					className={`sw-dd__draw${chartTypical ? ' is-estimated' : ''}`}
					style={{ height: DRAW_H }}
					{...track}
					onPointerMove={linkDays ? undefined : track.onPointerMove}
				>
					{hovered && (
						<span
							className="sw-dd__cursor"
							style={{ left: pct(hovered.from), width: `max(1px, ${(binSpan(hovered) / span) * 100}%)` }}
						/>
					)}
					{unsupported ? (
						<span className="sw-dd__empty">No power state reading for this drive.</span>
					) : (
						<svg
							viewBox={`0 0 ${span} ${DRAW_H}`}
							preserveAspectRatio="none"
							role="img"
							aria-label="Estimated power draw, with the no-standby estimate over standby periods"
						>
							{lines.map(l => (
								<line
									key={l.state}
									className={`sw-dd__level${l.current ? ' is-current' : ''}${l.watts === null ? ' is-unknown' : ''}`}
									x1={0}
									x2={span}
									y1={l.y}
									y2={l.y}
								/>
							))}
							<path className={`sw-dd__saved${savingsTypical ? ' is-estimated' : ''}`} d={paths.saved} />
							<path className={`sw-dd__estimate${benchmarkTypical ? ' is-estimated' : ''}`} d={paths.estimate} />
							<path className={`sw-dd__trace${traceTypical ? ' is-estimated' : ''}`} d={paths.trace} />
						</svg>
					)}
					{linkDays && (
						<div className="sw-dd__day-links" role="group" aria-label="Timeline days">
							{bins.map((bin, i) => (
								<Link
									key={bin.from}
									to={linkDays(bin.from)}
									aria-label={`View ${fmtDay(bin.from * 1000)}`}
									tabIndex={i === (focusedDay ?? bins.length - 1) ? 0 : -1}
									style={{ left: pct(bin.from), width: `${(binSpan(bin) / span) * 100}%` }}
									onPointerEnter={event => {
										if (event.pointerType !== 'touch') setHover(i);
									}}
									onFocus={() => {
										setFocusedDay(i);
										setHover(i);
									}}
									onBlur={() => setHover(null)}
									onKeyDown={event => {
										const link = event.currentTarget;
										const neighbor =
											event.key === 'ArrowLeft'
												? link.previousElementSibling
												: event.key === 'ArrowRight'
													? link.nextElementSibling
													: null;
										if (neighbor instanceof HTMLElement) {
											event.preventDefault();
											neighbor.focus();
										}
									}}
								/>
							))}
						</div>
					)}
				</div>
				<div className="sw-dd__levels" style={{ height: DRAW_H }}>
					{!unsupported &&
						lines.map((l, i) => (
							<span
								key={l.state}
								className={l.current ? 'is-current' : undefined}
								style={{ top: `${(labels[i]! / DRAW_H) * 100}%` }}
							>
								<LevelWatts
									slot={iconSlot}
									width={numCh}
									icon={
										l.watts !== null && l.typical ? (
											<InfoPopover
												icon="≈"
												label={`How ${l.state} is estimated`}
												dialogLabel={`${l.state} estimate`}
												width={280}
											>
												{l.estimate_basis}
											</InfoPopover>
										) : null
									}
									value={
										l.watts !== null ? (
											l.watts.toFixed(2)
										) : (
											<InfoPopover
												icon="?"
												label={`Why ${l.state} has no wattage`}
												dialogLabel={`${l.state} wattage`}
												width={260}
												color="var(--warn)"
												testId="draw-level-info"
											>
												{noFigure(l)}
											</InfoPopover>
										)
									}
									estimated={!!l.typical}
								/>{' '}
								W <span className="sw-dd__lvname">{l.state}</span>
							</span>
						))}
					<span className="sw-dd__zero">
						<LevelWatts slot={iconSlot} width={numCh} icon={null} value="0" estimated={false} /> W
					</span>
				</div>

				<span className="sw-dd__label">DISK I/O</span>
				<svg
					className="sw-dd__track"
					viewBox={`0 0 ${span} ${ACTIVITY_H}`}
					preserveAspectRatio="none"
					height={ACTIVITY_H}
					role="img"
					aria-label="Measured disk busy time"
					{...track}
				>
					<path className="sw-dd__busy" d={busy} />
				</svg>
				<span className="sw-dd__note">disk busy</span>

				{day && (
					<>
						<span className="sw-dd__label sw-dd__label--top">POOL</span>
						<div className="sw-dd__lanes">
							{lanes.length === 0 ? (
								<span className="sw-dd__none">{activity === null ? 'loading…' : 'no pool activity recorded'}</span>
							) : (
								lanes.map((l, i) => (
									<div key={l.name} className="sw-dd__lane" style={{ height: LANE_H }}>
										{l.bars.map((b, j) => (
											<span
												key={j}
												style={{
													left: pct(b.from),
													width: `${((b.to - b.from) / span) * 100}%`,
													background: LANE_COLORS[i % LANE_COLORS.length],
												}}
												title={`${l.name} · ${fmtClock(b.from * 1000, hour12)}–${fmtClock(b.to * 1000, hour12)}`}
											/>
										))}
									</div>
								))
							)}
						</div>
						<span className="sw-dd__note sw-dd__label--top">activity / causes</span>
					</>
				)}

				<span />
				<div className="sw-dd__axis">
					{ticks.map(x => (
						<span key={x}>{day ? fmtClock(x * 1000, hour12) : fmtDay(x * 1000)}</span>
					))}
				</div>
				<span />

				<span />
				<div className="sw-dd__readout" aria-live="polite">
					{hovered ? (
						<Readout bin={hovered} range={range} hour12={hour12} unknown={unknownIn(hovered, lines)} />
					) : (
						<span className="sw-fg-3">
							{linkDays ? (
								'Select a day in the draw chart to open it.'
							) : (
								<>
									<span className="sw-hover-only">Point at</span>
									<span className="sw-touch-only">Tap</span> a track for that {day ? 'minute' : weekly ? 'week' : 'day'}
									's figures.
								</>
							)}
						</span>
					)}
				</div>
				<span />
			</div>

			<div className="sw-dd__legend">
				<span>
					<i className="sw-dd__p--awake" />
					spinning
				</span>
				<span>
					<i className="sw-dd__p--low_power" />
					low power
				</span>
				<span>
					<i className="sw-dd__p--standby" />
					standby
				</span>
				<span>
					<i className="sw-dd__key-estimate" />
					no-standby estimate
				</span>
				<span>
					<i className="sw-dd__key-saved" />
					saved by standby
				</span>
				{chartTypical && (
					<span>
						<i className="sw-dd__key-typical" />
						includes typical wattage
					</span>
				)}
				{day &&
					lanes.map((l, i) => (
						<span key={l.name}>
							<i style={{ background: LANE_COLORS[i % LANE_COLORS.length] }} />
							{l.name}
						</span>
					))}
			</div>

			{day && wakes && (
				<div className="sw-dd__wakelist">
					<span className="eyebrow">Wakes</span>
					{wakes.length === 0 && (
						<span className="sw-fg-3">{windowLabel ? 'No wakes in this range.' : 'No wakes in the last 24 h.'}</span>
					)}
					{wakes.slice(0, 8).map(w => (
						<Link
							key={w.id}
							to={w.identity_id ? `/processes/${w.identity_id}` : '/events'}
							className="sw-dd__wakechip"
							title={wakeLabel(w)}
						>
							<span className="sw-dd__waketime">{fmtClock(w.woken_at * 1000, hour12)}</span>
							{wakeLabel(w)}
						</Link>
					))}
					{wakes.length > 8 && (
						<Link to="/events" className="sw-dd__more">
							{wakes.length - 8} more →
						</Link>
					)}
				</div>
			)}
		</div>
	);
}
