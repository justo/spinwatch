import type { FleetPowerDrive, PowerBin } from '@spinwatch/shared';
import type { Disk, Tier } from '../../api';
import { MINI_H, miniDrawPaths } from './geometry';
import { fmtEnergy, fmtWatts } from './range';

export const driveName = (d: Pick<Disk, 'label' | 'device'>) => d.label ?? d.device.replace(/^\/dev\//, '');

export function stateWord(tier: Tier | null, present: boolean): { word: string; glyph: string; key: string } {
	if (!present) return { word: 'not reported', glyph: '–', key: 'unobserved' };
	switch (tier) {
		case 'spinning':
			return { word: 'spinning', glyph: '●', key: 'awake' };
		case 'low_power':
			return { word: 'low power', glyph: '◐', key: 'low_power' };
		case 'sleep':
			return { word: 'standby', glyph: '○', key: 'standby' };
		case 'unsupported':
			return { word: 'not supported', glyph: '–', key: 'unobserved' };
		case 'unreadable':
			return { word: 'unreadable', glyph: '?', key: 'unobserved' };
		default:
			return { word: 'no reading', glyph: '–', key: 'unobserved' };
	}
}

function MiniDraw({ bins }: { bins: PowerBin[] }) {
	const { trace, saved } = miniDrawPaths(bins);
	const drawTypical = bins.some(b => b.avg_w !== null && b.typical?.used);
	const savingsTypical = bins.some(b => b.typical?.saved && b.avg_w !== null && (b.no_standby_avg_w ?? 0) > b.avg_w);
	return (
		<svg
			className={`sw-dd__mini${drawTypical || savingsTypical ? ' is-estimated' : ''}`}
			viewBox={`0 0 ${Math.max(1, bins.length)} ${MINI_H}`}
			preserveAspectRatio="none"
			height={MINI_H}
			aria-hidden
		>
			<path className={`sw-dd__saved${savingsTypical ? ' is-estimated' : ''}`} d={saved} />
			<path className={`sw-dd__trace${drawTypical ? ' is-estimated' : ''}`} d={trace} />
		</svg>
	);
}

function Tile({
	disk,
	power,
	selected,
	onSelect,
}: {
	disk: Disk;
	power: FleetPowerDrive | undefined;
	selected: boolean;
	onSelect: (id: number) => void;
}) {
	const present = disk.present !== false;
	const st = stateWord(disk.current_tier, present);
	const now = present ? power?.now : undefined;
	const saved = power?.totals.saved_wh ?? null;
	return (
		<button
			type="button"
			className={`sw-dd__tile sw-dd__tile--${st.key}${selected ? ' is-selected' : ''}`}
			aria-pressed={selected}
			onClick={() => onSelect(disk.id)}
		>
			<span className="sw-dd__tile-top">
				<span className="sw-dd__tile-name">{driveName(disk)}</span>
				<span
					className={`sw-dd__state sw-dd__state--${st.key}`}
					title={
						present && disk.current_tier === 'unsupported' ? 'SAS/Other · power state not read yet (#355)' : undefined
					}
				>
					{st.glyph} {st.word}
				</span>
			</span>
			<MiniDraw bins={power?.day ?? []} />
			<span className="sw-dd__tile-foot">
				<span
					className={now?.typical ? 'sw-dd__est-num' : undefined}
					title={now?.lower_bound ? 'lower bound: no recent busy-time record' : 'estimated draw now'}
				>
					{now?.lower_bound && now.watts !== null ? '≥ ' : ''}
					{fmtWatts(now?.watts ?? null)}
				</span>
				<span
					className={`${saved && saved > 0 ? 'sw-dd__saved-text' : 'sw-fg-3'}${power?.totals.typical?.saved ? ' sw-dd__est-num' : ''}`}
					title="saved by standby, estimated"
				>
					{saved === null ? '—' : `${fmtEnergy(saved)} saved`}
				</span>
			</span>
		</button>
	);
}

export function FleetStrip({
	disks,
	power,
	selected,
	onSelect,
}: {
	disks: Disk[];
	power: Map<number, FleetPowerDrive>;
	selected: number | null;
	onSelect: (id: number) => void;
}) {
	const pools = new Map<string, Disk[]>();
	for (const d of disks) {
		const key = d.pool ?? '— no pool';
		pools.set(key, [...(pools.get(key) ?? []), d]);
	}
	return (
		<section className="sw-dd__fleet" aria-label="All drives">
			{[...pools.entries()].map(([pool, members]) => (
				<div key={pool} className="sw-dd__pool">
					<div className="sw-dd__pool-head">
						<span className="sw-dd__pool-name">{pool}</span>
						<span>
							{members.length} drive{members.length === 1 ? '' : 's'}
						</span>
					</div>
					<div className="sw-dd__tiles">
						{members.map(d => (
							<Tile key={d.id} disk={d} power={power.get(d.id)} selected={d.id === selected} onSelect={onSelect} />
						))}
					</div>
				</div>
			))}
		</section>
	);
}
