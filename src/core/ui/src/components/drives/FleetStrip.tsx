import type { FleetPowerDrive, PowerBin } from '@spinwatch/shared';
import type { Disk, Tier } from '../../api';
import { binSpan, type ColumnKey } from './geometry';
import { fmtEnergy, fmtWatts } from './range';

export const driveName = (d: Pick<Disk, 'label' | 'device'>) => d.label ?? d.device.replace(/^\/dev\//, '');

export function stateWord(tier: Tier | null, present: boolean): { word: string; glyph: string; key: string } {
	if (!present) return { word: 'missing', glyph: '×', key: 'missing' };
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

// The class holding most of an hour, so the 24h bar reads at a glance.
function dominant(b: PowerBin): ColumnKey {
	const s = b.seconds;
	const span = binSpan(b) || 1;
	const known: [ColumnKey, number][] = [
		['awake', s.busy + s.awake],
		['low_power', s.low_power],
		['standby', s.standby],
	];
	const [key, v] = known.reduce((a, c) => (c[1] > a[1] ? c : a));
	return v >= span / 2 || v > span - (s.busy + s.awake + s.low_power + s.standby) ? key : 'unobserved';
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
	const st = stateWord(disk.current_tier, disk.present !== false);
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
					title={disk.current_tier === 'unsupported' ? 'SAS/Other · power state not read yet (#355)' : undefined}
				>
					{st.glyph} {st.word}
				</span>
			</span>
			<span className="sw-dd__mini" aria-hidden>
				{(power?.day ?? []).map(b => (
					<span key={b.from} className={`sw-dd__p--${dominant(b)}`} />
				))}
			</span>
			<span className="sw-dd__tile-foot">
				<span title={power?.now.lower_bound ? 'lower bound: no recent busy-time record' : 'estimated draw now'}>
					{power?.now.lower_bound && power.now.watts !== null ? '≥ ' : ''}
					{fmtWatts(power?.now.watts ?? null)}
				</span>
				<span className={saved && saved > 0 ? 'sw-dd__saved-text' : 'sw-fg-3'} title="saved by standby, estimated">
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
				<div key={pool} className="sw-dd__pool" style={{ flexGrow: members.length }}>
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
