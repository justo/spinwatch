// The cards on /preview, grouped by where the app shows them. Every card renders a component the
// app itself uses. When a page stops using one, remove its card too. A `key` that matches a card in
// the design bundle's manifest is what `scripts/design/screenshots.ts <key>` compares side by side.
import type { CSSProperties, ReactNode } from 'react';
import { useState } from 'react';
import { AccountCard } from '../components/AccountCard';
import { AlertList } from '../components/AlertList';
import { ApiKeysCard } from '../components/ApiKeysCard';
import { CaptureCoverageList } from '../components/CaptureCoverageList';
import { CopyButton } from '../components/CopyButton';
import { DatabaseCard } from '../components/DatabaseCard';
import { DiagnosticsCard } from '../components/DiagnosticsCard';
import { EnhancedTracingCard } from '../components/EnhancedTracingCard';
import { KnowledgeDigestCard } from '../components/KnowledgeDigestCard';
import { LogLevelCard } from '../components/LogLevelCard';
import { LogViewer, type LevelChip, type SourceChip } from '../components/LogViewer';
import { PlatformCard } from '../components/PlatformCard';
import { PlatformExpiryBanner } from '../components/PlatformExpiryBanner';
import { PoolsCard } from '../components/PoolsCard';
import { ProbeDiagnostics } from '../components/ProbeDiagnostics';
import { RemedyCard } from '../components/RemedyCard';
import { SmbClients } from '../components/SmbClients';
import { TierNoticeCard } from '../components/TierNoticeCard';
import { WakeCausesCard } from '../components/WakeCausesCard';
import { ChangeComparisonPanel } from '../components/changes/ChangeComparisonPanel';
import { ChangeComparisonView } from '../components/changes/ChangeComparisonView';
import { ChangeMarkerForm } from '../components/changes/ChangeMarkerForm';
import { improvementComparison } from '../components/changes/fixtures';
import { DashboardSettingsButton, DashboardSettingsDrawer } from '../components/dashboard/DashboardSettingsDrawer';
import { StatCards } from '../components/dashboard/StatCards';
import { CaptureHealthPanel } from '../components/debug/CaptureHealthPanel';
import { DriveHead } from '../components/drives/DriveHead';
import { DriveModelCard } from '../components/drives/DriveModelCard';
import { AlertsPanel, IdentityPanel, InspectionPanel, PowerConfigPanel } from '../components/drives/DrivePanels';
import { DriveSettingsTable } from '../components/drives/DriveSettingsTable';
import { DriveTimeline } from '../components/drives/DriveTimeline';
import { FleetStrip } from '../components/drives/FleetStrip';
import { IoAttribution } from '../components/drives/IoAttribution';
import { PowerDateForm } from '../components/drives/PowerDateForm';
import { PowerSection } from '../components/drives/PowerSection';
import { SystemPower } from '../components/drives/SystemPower';
import '../components/drives/drives.css';
import { EventStrip } from '../components/identity/EventStrip';
import { StoredWriteKey } from '../components/remedies/StoredWriteKey';
import { ChangesPanel } from '../components/settings/ChangesPanel';
import { ConfigToggle } from '../components/settings/ConfigToggle';
import { NumberRow } from '../components/settings/NumberRow';
import { describeEdit } from '../components/settings/changes';
import { useSettingsConfig, type SettingsConfig } from '../components/settings/useSettingsConfig';
import { ArrowIcon } from '../components/ui/ArrowIcon';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Card } from '../components/ui/Card';
import { ClockIcon } from '../components/ui/ClockIcon';
import { CloseButton } from '../components/ui/CloseButton';
import { InfoPopover } from '../components/ui/InfoPopover';
import { ActionError, RequestError } from '../components/ui/RequestError';
import { Segmented } from '../components/ui/Segmented';
import { StatPill } from '../components/ui/StatPill';
import { CheckIcon, WarningIcon } from '../components/ui/StatusIcons';
import { Toggle } from '../components/ui/Toggle';
import { normalizeCards } from '../store/dashboardSlice';
import { remedyFixture } from '../test/remedyFixture';
import { ALERTS, DRIVES, HOUR_SEC, NOW, NOW_SEC, TANK_DRIVES } from './fixtures';
import { DRIVE_ACTIVITY, DRIVE_POWER, DRIVE_WAKES, ESTIMATES, FLEET_POWER, INSPECTION } from './power';
import { timelineCards } from './timeline';

export interface PreviewEntry {
	key: string;
	label: string;
	node: ReactNode;
}

const noop = () => {};
const row: CSSProperties = { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' };

const Wide = ({ width = 880, children }: { width?: number; children: ReactNode }) => (
	<div style={{ width }}>{children}</div>
);

// A fixed drawer is laid out against its nearest transformed ancestor. Without this box it covers
// the right of every other card and swallows e2e pointer input.
const DrawerBox = ({ children }: { children: ReactNode }) => (
	<div style={{ width: 880, minHeight: 420, position: 'relative', transform: 'translateZ(0)', overflow: 'hidden' }}>
		{children}
	</div>
);

const Controls = () => {
	const [on, setOn] = useState(true);
	const [format, setFormat] = useState<'12h' | '24h'>('24h');
	return (
		<div style={row}>
			<Toggle label="Example" checked={on} onChange={setOn} />
			<Toggle label="Disabled example" checked={false} disabled onChange={noop} />
			<Segmented
				label="Time format"
				options={[
					{ key: '12h', label: '12H' },
					{ key: '24h', label: '24H' },
				]}
				value={format}
				onChange={setFormat}
			/>
			<CopyButton text="example" />
			<InfoPopover icon={<ClockIcon />} label="More" dialogLabel="Example details">
				Opens on click, so it works on touch too.
			</InfoPopover>
			<CloseButton aria-label="Dismiss" />
		</div>
	);
};

const WithConfig = ({ children }: { children: (config: SettingsConfig) => ReactNode }) => (
	<Wide width={620}>{children(useSettingsConfig())}</Wide>
);

const Logs = () => {
	const [filter, setFilter] = useState<LevelChip>('ALL');
	const [source, setSource] = useState<SourceChip>('BOTH');
	const [search, setSearch] = useState('');
	const [paused, setPaused] = useState(true);
	return (
		<Wide>
			<LogViewer
				entries={[
					{ time: NOW - 9000, level: 'INFO', msg: 'poll complete', source: 'core' },
					{ time: NOW - 6000, level: 'WARN', msg: 'drive did not answer', source: 'probe' },
					{ time: NOW - 3000, level: 'ERROR', msg: 'probe unreachable', source: 'core' },
				]}
				filter={filter}
				source={source}
				search={search}
				onFilterChange={setFilter}
				onSourceChange={setSource}
				onSearchChange={setSearch}
				paused={paused}
				onTogglePause={() => setPaused(p => !p)}
				onClear={noop}
			/>
		</Wide>
	);
};

const captureHealth = {
	state: 'active' as const,
	reason: null,
	hooks: [
		{ hook: 'read', state: 'attached' as const },
		{ hook: 'spa_sync', state: 'attached' as const },
		{ hook: 'mmap_write', state: 'missing' as const },
	],
	summaries: Array.from({ length: 30 }, (_, i) => ({
		seq: i + 1,
		at_ms: NOW - (30 - i) * 1000,
		duration_us: 800 + (i % 7) * 40,
		hook_calls: { read: 40 + (i % 9) * 5, spa_sync: i % 5 === 0 ? 1 : 0 },
		streams: { activity: { rows: 20 + i, capacity: 16_384 }, txg_syncs: { rows: 1, capacity: 1024 } },
		drops: { activity_full: i === 12 ? 4 : 0 },
		writers: { state: 'on' as const, unverified: 0, settled_ms: NOW - (30 - i) * 1000 - 250 },
		feed: { next_seq: 5000 + i * 20, dropped: 0, waiting: (i % 10) * 20 },
	})),
	core: { drained_at_ms: NOW - 5000, cursor: 5480, rows: 120, lag: 100 },
};

const covered = { covered: true, gap_seconds: 0 };

export const registry: { title: string; cards: PreviewEntry[] }[] = [
	{
		title: 'Building blocks',
		cards: [
			{
				key: 'badges',
				label: 'Badges',
				node: (
					<div style={row}>
						<Badge tone="ok">online</Badge>
						<Badge tone="warn">standby</Badge>
						<Badge tone="alert">error</Badge>
						<Badge tone="info">scrub</Badge>
						<Badge>idle</Badge>
					</div>
				),
			},
			{
				key: 'buttons',
				label: 'Buttons',
				node: (
					<div style={row}>
						<Button variant="primary">Wake pool</Button>
						<Button variant="secondary">Poll now</Button>
						<Button variant="ghost">Cancel</Button>
					</div>
				),
			},
			{ key: 'controls', label: 'Controls', node: <Controls /> },
			{
				key: 'icons',
				label: 'Icons',
				node: (
					<div style={row}>
						<CheckIcon />
						<WarningIcon />
						<ClockIcon />
						<ArrowIcon />
						<ArrowIcon dir="left" />
					</div>
				),
			},
			{
				key: 'card',
				label: 'Card',
				node: (
					<Card title="POOL · tank" meta="raidz2" accent>
						<div style={{ display: 'flex', gap: 24 }}>
							<StatPill label="Drives" value="012" />
							<StatPill label="Wakes 24h" value="312" tone="warn" />
							<StatPill label="Alerts" value="001" tone="alert" />
						</div>
					</Card>
				),
			},
			{
				key: 'errors',
				label: 'Failed requests',
				node: (
					<div style={{ display: 'grid', gap: 12 }}>
						<RequestError retry={noop}>Could not load drives.</RequestError>
						<RequestError retry={noop} stale>
							Could not refresh drives.
						</RequestError>
						<ActionError>Save failed: offline</ActionError>
					</div>
				),
			},
		],
	},
	{
		title: 'Dashboard',
		cards: [
			{ key: 'alerts', label: 'Alerts', node: <AlertList /> },
			{
				key: 'stat-cards',
				label: 'Stat cards (all of them on)',
				node: (
					<Wide>
						<StatCards
							cards={normalizeCards(null).map(c => ({ ...c, on: true }))}
							drives={DRIVES}
							stats={{
								drives_spinning: 1,
								drives_low_power: 0,
								drives_sleeping: 2,
								wakes_24h: 9,
								wakes_7d: 42,
								wakes_30d: 160,
								top_waker_7d: null,
							}}
							sleeping={2}
							total={3}
							asleep24h={81}
						/>
					</Wide>
				),
			},
			{
				key: 'wake-causes',
				label: 'Wake causes',
				node: (
					<Wide>
						<WakeCausesCard group="preview-expanded" />
					</Wide>
				),
			},
			{
				key: 'knowledge-digest',
				label: 'Notice · processes recognised after an update',
				node: <KnowledgeDigestCard />,
			},
			{ key: 'tier-notice', label: 'Notice · power states reclassified', node: <TierNoticeCard /> },
			{
				key: 'dashboard-settings',
				label: 'Dashboard settings (press the gear)',
				node: (
					<DrawerBox>
						<DashboardSettingsButton />
						<DashboardSettingsDrawer pools={[{ key: 'tank', label: 'tank' }]} />
					</DrawerBox>
				),
			},
		],
	},
	{
		title: 'Timeline',
		cards: [
			{ key: 'pool-collapsed', label: 'Pool, collapsed', node: timelineCards.collapsed },
			{ key: 'pool-expanded', label: 'Pool, expanded', node: timelineCards.expanded },
			{ key: 'pool-unknown', label: 'Drives with no known pool', node: timelineCards.unknownPool },
			{ key: 'pool-vdev-state', label: 'Faulted and degraded drives', node: timelineCards.vdev },
			{ key: 'pool-maintenance', label: 'ZFS maintenance (pinned lanes)', node: timelineCards.maintenance },
			{ key: 'pool-dense', label: '420 sessions and 40 spin-ups', node: timelineCards.dense },
			{ key: 'pool-group', label: 'Two pools, synced', node: timelineCards.group },
			{ key: 'pool-stress', label: '12 pools, synced', node: timelineCards.stress },
			{
				key: 'maintenance-panel',
				label: 'Detail panel · ZFS maintenance',
				node: <DrawerBox>{timelineCards.maintenanceDetail}</DrawerBox>,
			},
			{
				key: 'event-strip',
				label: 'Process page · every run on one strip',
				node: (
					<Wide>
						<EventStrip
							events={DRIVE_ACTIVITY.map((a, i) => ({
								id: i,
								startedAt: a.from,
								endedAt: a.to,
								wokeDisk: i % 2 === 0,
							}))}
							hour12={false}
						/>
					</Wide>
				),
			},
			{
				key: 'smb-clients',
				label: 'Events · SMB clients at a wake',
				node: <SmbClients eventId={1} wokenAt={NOW_SEC - HOUR_SEC} />,
			},
		],
	},
	{
		title: 'Power',
		cards: [
			{
				key: 'system-power',
				label: 'All drives · savings',
				node: (
					<Wide>
						<SystemPower disks={DRIVES} fleet={FLEET_POWER} />
					</Wide>
				),
			},
			{
				key: 'fleet-strip',
				label: 'All drives · tiles',
				node: (
					<Wide>
						<FleetStrip
							disks={DRIVES}
							power={new Map(FLEET_POWER.drives.map(d => [d.disk_id, d]))}
							selected={1}
							onSelect={noop}
						/>
					</Wide>
				),
			},
			{
				key: 'drive-detail',
				label: 'One drive · 24 hours',
				node: (
					<Wide>
						<section className="sw-dd__detail">
							<DriveHead disk={TANK_DRIVES[0]!} now={DRIVE_POWER.now} nowSec={NOW_SEC} />
							<DriveTimeline
								power={DRIVE_POWER}
								range="day"
								wakes={DRIVE_WAKES}
								activity={DRIVE_ACTIVITY}
								unsupported={false}
							/>
							<PowerSection power={DRIVE_POWER} range="day" />
							<IoAttribution diskId={1} range="day" nowSec={NOW_SEC} />
						</section>
					</Wide>
				),
			},
			{
				key: 'drive-panels',
				label: 'One drive · panels',
				node: (
					<Wide>
						<div className="sw-dd__panels">
							<InspectionPanel inspection={INSPECTION} disk={TANK_DRIVES[0]!} />
							<PowerConfigPanel inspection={INSPECTION} />
							<IdentityPanel disk={TANK_DRIVES[0]!} createdAt={NOW_SEC - 90 * 24 * HOUR_SEC} />
							<AlertsPanel alerts={ALERTS.slice(1)} inspection={INSPECTION} />
						</div>
					</Wide>
				),
			},
			{
				key: 'power-dates',
				label: 'Date range form',
				node: <PowerDateForm now={NOW_SEC} onApply={noop} />,
			},
			{
				key: 'drive-settings',
				label: 'TrueNAS settings by drive',
				node: (
					<Wide width={620}>
						<DriveSettingsTable disks={DRIVES} />
					</Wide>
				),
			},
			{
				key: 'drive-model',
				label: 'Drive models · one model',
				node: (
					<Wide width={620}>
						<DriveModelCard model={TANK_DRIVES[0]!.model} disks={TANK_DRIVES} estimates={ESTIMATES} />
					</Wide>
				),
			},
		],
	},
	{
		title: 'Change markers and patches',
		cards: [
			{
				key: 'change-comparison',
				label: 'Before and after, capped by a neighbouring change',
				node: (
					<Wide width={760}>
						<ChangeComparisonPanel markerId={1} />
					</Wide>
				),
			},
			{
				key: 'change-comparison-short',
				label: 'Before and after, under a day old',
				node: (
					<Wide width={760}>
						<ChangeComparisonView
							comparison={{ ...improvementComparison(), short: true, window_seconds: 6 * 3600, limited_by: ['now'] }}
						/>
					</Wide>
				),
			},
			{
				key: 'change-marker-form',
				label: 'Add a marker',
				node: (
					<Wide width={760}>
						<ChangeMarkerForm drives={DRIVES} onCreated={noop} />
					</Wide>
				),
			},
			{
				key: 'remedy-offered',
				label: 'Patch, observed on a drive',
				node: <RemedyCard remedy={remedyFixture()} />,
			},
			{
				key: 'remedy-not-offered',
				label: 'Patch, not yet observed on a drive',
				node: (
					<RemedyCard
						remedy={remedyFixture({
							offered: false,
							not_offered: 'SpinWatch has not yet observed a drive’s idle timer being reset.',
							evidence: [],
						})}
					/>
				),
			},
		],
	},
	{
		title: 'Settings',
		cards: [
			{
				key: 'settings-rows',
				label: 'Number and toggle rows',
				node: (
					<WithConfig>
						{config => (
							<Card title="Polling">
								<NumberRow name="poll_interval_seconds" config={config} justSaved={false} onEnter={noop} />
								<ConfigToggle
									label="Continuous attribution"
									help="Record what processes do between wakes"
									checked
									disabled={false}
									onChange={noop}
								/>
							</Card>
						)}
					</WithConfig>
				),
			},
			{ key: 'settings-pools', label: 'Pools', node: <WithConfig>{c => <PoolsCard config={c} />}</WithConfig> },
			{
				key: 'settings-tracing',
				label: 'Enhanced tracing',
				node: <WithConfig>{c => <EnhancedTracingCard config={c} />}</WithConfig>,
			},
			{
				key: 'settings-logging',
				label: 'Log levels',
				node: <WithConfig>{c => <LogLevelCard config={c} />}</WithConfig>,
			},
			{
				key: 'settings-changes',
				label: 'Changes panel (unsaved, applied, waiting and failed)',
				node: (
					<Wide width={300}>
						<ChangesPanel
							keyState="idle"
							unsaved={[describeEdit('poll_interval_seconds', '30', '60')]}
							saving={false}
							saveError="offline"
							lastSaved={null}
							changes={[
								{
									id: 'enhanced-tracing',
									label: 'Enhanced tracing',
									value: 'on',
									anchor: 'enhanced-tracing',
									state: 'applied',
								},
								{
									id: 'log-level:probe',
									label: 'Probe log level',
									value: 'debug',
									anchor: 'logging',
									state: 'waiting',
									note: 'the probe is not answering',
								},
								{
									id: 'pool:tank',
									label: 'Pool tank',
									value: 'not monitored',
									anchor: 'pools',
									state: 'failed',
									note: 'offline',
								},
							]}
							onSave={noop}
							onDiscard={noop}
							onClear={noop}
						/>
					</Wide>
				),
			},
			{
				key: 'settings-truenas',
				label: 'TrueNAS connection',
				node: (
					<Wide width={620}>
						<PlatformCard />
						<StoredWriteKey />
					</Wide>
				),
			},
			{
				key: 'settings-access',
				label: 'Account and API keys',
				node: (
					<Wide width={620}>
						<div style={{ display: 'grid', gap: 12 }}>
							<AccountCard />
							<ApiKeysCard />
						</div>
					</Wide>
				),
			},
			{
				key: 'database',
				label: 'Database',
				node: (
					<Wide width={620}>
						<DatabaseCard />
					</Wide>
				),
			},
			{
				key: 'diagnostics',
				label: 'Diagnostic report',
				node: (
					<Wide width={620}>
						<DiagnosticsCard />
					</Wide>
				),
			},
		],
	},
	{
		title: 'System and logs',
		cards: [
			{
				key: 'key-expiry',
				label: 'Banner · TrueNAS key about to expire',
				node: (
					<Wide>
						<PlatformExpiryBanner
							platform={{
								credential: null,
								probe: {
									state: 'connected',
									key_configured: true,
									capabilities: [],
									key: { expires_at: new Date(Date.now() + 3 * 86_400_000).toISOString() },
								},
							}}
						/>
					</Wide>
				),
			},
			{
				key: 'capture-coverage',
				label: 'Capture coverage by pool',
				node: (
					<Wide width={620}>
						<CaptureCoverageList
							coverage={{
								status: { state: 'active', verdict: 'ok', missing_hooks: [], writer_tracing: 'on' },
								recording: true,
								window_seconds: 86_400,
								pools: [
									{ pool: 'tank', streams: { activity: covered, reads: covered, writers: covered } },
									{
										pool: 'pool2',
										has_zvols: true,
										streams: { activity: covered, reads: { covered: true, gap_seconds: 60 }, writers: covered },
									},
								],
							}}
						/>
					</Wide>
				),
			},
			{
				key: 'probe-diagnostics',
				label: 'Host checks that failed',
				node: (
					<Wide>
						<ProbeDiagnostics
							compat={{
								ok: false,
								checks: [
									{ name: 'zpool', required: 'present', found: '', status: 'fail', detail: 'The host has no zpool.' },
									{ name: 'journalctl', required: 'present', found: '', status: 'warn', detail: 'No journalctl.' },
									{ name: 'hdparm', required: 'present', found: '9.65', status: 'ok', detail: '' },
								],
							}}
						/>
					</Wide>
				),
			},
			{
				key: 'capture-health',
				label: 'eBPF capture health',
				node: (
					<Wide>
						<CaptureHealthPanel health={captureHealth} connection="open" />
					</Wide>
				),
			},
			{ key: 'logs', label: 'Log viewer', node: <Logs /> },
		],
	},
];
