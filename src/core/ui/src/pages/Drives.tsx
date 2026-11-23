import { useEffect, useState } from 'react';
import { api } from '../api';
import { useStore } from '../store';
import type { Disk, Tier } from '../api';
import { Card } from '../components/ui/Card';
import { PALETTES, DEFAULT_PALETTE_KEY, tierToPowerState } from '../lib/powerStates';
import { vdevRoleLabel } from '../components/timeline/lib/vdevRole';

const TIER_LABEL: Record<Tier, string> = {
	spinning: 'Spinning',
	low_power: 'Low Power',
	sleep: 'Asleep',
	unreadable: 'Unreadable',
	unsupported: 'Not supported',
};

const UNSUPPORTED_NOTE = 'SAS/Other · power state not supported yet';
const SAS_ISSUE_URL = 'https://github.com/justo/spinwatch/issues/355';

const palette = PALETTES[DEFAULT_PALETTE_KEY];

// Null is no disk_states row at all — the drive has never been observed, which
// is not the same as observing it asleep. It reads with the same name and
// colour the timeline gives that state. A tier this build has no label for
// names itself rather than rendering a bare dot with nothing beside it.
function tierLabel(tier: Tier | null): string {
	if (!tier) return palette.nodata.label;
	return TIER_LABEL[tier] ?? tier;
}

function stateColor(tier: Tier | null): string {
	return palette[tierToPowerState(tier)].color;
}

// A state SSE delivered while the fetch was in flight is newer than the fetched row.
function newerState(fetched: Disk, live: Disk | undefined): Disk {
	if (!live || (live.last_state_change ?? 0) <= (fetched.last_state_change ?? 0)) return fetched;
	const { current_raw_state, current_tier, last_state_change, last_seen_at, present } = live;
	return { ...fetched, current_raw_state, current_tier, last_state_change, last_seen_at, present };
}

export default function Drives() {
	const [order, setOrder] = useState<Disk[]>([]);
	const [loading, setLoading] = useState(true);
	// Rendered from the store, which SSE keeps live (#528).
	const live = useStore(s => s.drives);

	useEffect(() => {
		api
			.getDisks()
			.then(fetched => {
				const store = useStore.getState();
				store.setDrives(fetched.map(d => newerState(d, store.drives[d.id])));
				setOrder(fetched);
			})
			.catch(() => {})
			.finally(() => setLoading(false));
	}, []);

	if (loading) return <div className="loading">Loading…</div>;

	const disks = order.map(d => live[d.id] ?? d);

	const missing = disks.filter(d => d.present === false).length;

	return (
		<Card title="Drives" meta={missing > 0 ? `${disks.length} drives · ${missing} missing` : `${disks.length} drives`}>
			<div className="sw-table-wrap">
				<table className="sw-table sw-table--stack">
					<thead>
						<tr>
							<th>State</th>
							<th>Dev</th>
							<th>Pool</th>
							<th>Model</th>
							<th className="sw-table__num">Wakes / 24h</th>
						</tr>
					</thead>
					<tbody>
						{disks.map(disk => {
							const tier = disk.current_tier;
							// An absent drive keeps its last observed tier in the database.
							// Rendering it would say "Spinning" about a drive that is not in
							// the machine (#286).
							const gone = disk.present === false;
							return (
								<tr key={disk.id}>
									<td data-label="State">
										<span title={!gone && tier === 'unsupported' ? UNSUPPORTED_NOTE : undefined}>
											<span className="sw-dot" style={{ background: gone ? palette.nodata.color : stateColor(tier) }} />
											{gone ? 'Missing' : tierLabel(tier)}
										</span>
										{!gone && tier === 'unsupported' && (
											<span className="sw-fg-3" style={{ fontSize: 11, marginLeft: 8 }}>
												{UNSUPPORTED_NOTE} ·{' '}
												<a href={SAS_ISSUE_URL} target="_blank" rel="noreferrer">
													#355
												</a>
											</span>
										)}
									</td>
									<td className="sw-mono" data-label="Dev">
										{disk.label ?? disk.device}
									</td>
									<td className="sw-fg-3" data-label="Pool">
										{disk.pool ?? '—'}
										{disk.pool && vdevRoleLabel(disk) && (
											<span className="sw-role-chip" style={{ marginLeft: 6 }}>
												{vdevRoleLabel(disk)}
											</span>
										)}
									</td>
									<td className="sw-fg-3" data-label="Model">
										{disk.model ?? '—'}
									</td>
									<td
										className="sw-tnum sw-table__num"
										data-label="Wakes / 24h"
										style={{ color: disk.wake_count_24h > 100 ? 'var(--warn)' : undefined }}
									>
										{disk.wake_count_24h}
									</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			</div>
		</Card>
	);
}
