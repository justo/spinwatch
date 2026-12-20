import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import type { FleetPower } from '@spinwatch/shared';
import { api, type Disk } from '../../api';
import { useStore } from '../../store';
import { defaultDashboardSettings, loadDashboardSettings } from '../../store/dashboardSlice';
import { DashboardSettingsButton, DashboardSettingsDrawer, moveCard } from './DashboardSettingsDrawer';
import { StatCards } from './StatCards';
import { TrackConfigProvider, useTrackConfig } from '../timeline/TrackConfigContext';

const pools = [
	{ key: 'tank', label: 'tank' },
	{ key: 'backup', label: 'backup' },
];

function reset() {
	localStorage.clear();
	vi.spyOn(api, 'putPreference').mockResolvedValue({ ok: true });
	useStore.setState({
		dashboard: defaultDashboardSettings(),
		dashboardSettingsOpen: false,
		dashboardSaveFailed: false,
		selectedDetail: null,
	});
}

describe('moveCard', () => {
	const cards = defaultDashboardSettings().cards.slice(0, 3);
	it('moves a card and leaves out-of-range moves alone', () => {
		expect(moveCard(cards, 0, 2).map(c => c.id)).toEqual([cards[1]!.id, cards[2]!.id, cards[0]!.id]);
		expect(moveCard(cards, 0, -1)).toBe(cards);
		expect(moveCard(cards, 2, 3)).toBe(cards);
	});
});

describe('DashboardSettingsDrawer', () => {
	beforeEach(reset);

	it('opens from the gear and closes on Escape', () => {
		render(
			<>
				<DashboardSettingsButton />
				<DashboardSettingsDrawer pools={pools} />
			</>,
		);
		const gear = screen.getByRole('button', { name: 'Dashboard settings' });
		expect(screen.getByTestId('dashboard-settings')).not.toHaveClass('is-open');
		fireEvent.click(gear);
		expect(screen.getByTestId('dashboard-settings')).toHaveClass('is-open');
		expect(gear).toHaveAttribute('aria-expanded', 'true');
		fireEvent.keyDown(document, { key: 'Escape' });
		expect(screen.getByTestId('dashboard-settings')).not.toHaveClass('is-open');
	});

	it('returns focus to the gear when the scrim closes it', () => {
		const { container } = render(
			<>
				<DashboardSettingsButton />
				<DashboardSettingsDrawer pools={pools} />
			</>,
		);
		const gear = screen.getByRole('button', { name: 'Dashboard settings' });
		gear.focus();
		fireEvent.click(gear);
		(document.activeElement as HTMLElement).blur();
		fireEvent.click(container.querySelector('.sw-drawer-scrim')!);
		expect(document.activeElement).toBe(gear);
	});

	it('says when a save was refused', () => {
		useStore.setState({ dashboardSettingsOpen: true, dashboardSaveFailed: true });
		render(<DashboardSettingsDrawer pools={pools} />);
		expect(screen.getByRole('status')).toHaveTextContent('Not saved to SpinWatch yet');
	});

	it('closes when a timeline detail opens', () => {
		useStore.setState({ dashboardSettingsOpen: true });
		render(<DashboardSettingsDrawer pools={pools} />);
		useStore.setState({ selectedDetail: { kind: 'identity', id: 1 } as never });
		return waitFor(() => expect(useStore.getState().dashboardSettingsOpen).toBe(false));
	});

	it('reorders with the arrow keys on the drag handle, and toggles stat cards', () => {
		useStore.setState({ dashboardSettingsOpen: true });
		render(<DashboardSettingsDrawer pools={pools} />);
		expect(screen.queryByRole('button', { name: /^Move / })).toBeNull();
		fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Power saved · 24h' }), { key: 'ArrowUp' });
		expect(
			useStore
				.getState()
				.dashboard.cards.slice(0, 2)
				.map(c => c.id),
		).toEqual(['live-power', 'saved-24h']);
		fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Live power' }), { key: 'ArrowUp' });
		expect(useStore.getState().dashboard.cards[0]!.id).toBe('live-power');
		fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Live power' }), { key: 'ArrowDown' });
		expect(
			useStore
				.getState()
				.dashboard.cards.slice(0, 2)
				.map(c => c.id),
		).toEqual(['saved-24h', 'live-power']);
		fireEvent.click(within(screen.getByTestId('stat-card-wakes-7d')).getByRole('switch'));
		expect(useStore.getState().dashboard.cards.find(c => c.id === 'wakes-7d')?.on).toBe(true);
	});

	it('sets the homepage track options, window, expansion and shown pools', () => {
		useStore.setState({ dashboardSettingsOpen: true });
		render(<DashboardSettingsDrawer pools={pools} />);
		fireEvent.click(screen.getByRole('switch', { name: 'Platter I/O' }));
		fireEvent.click(screen.getByRole('radio', { name: 'Caret' }));
		fireEvent.click(screen.getByRole('radio', { name: '7D' }));
		fireEvent.click(screen.getByRole('switch', { name: 'Expand pools' }));
		fireEvent.click(screen.getByRole('switch', { name: 'Show backup' }));
		const s = useStore.getState().dashboard;
		expect(s.tracks.showPlatterIo).toBe(false);
		expect(s.tracks.nowMarkerStyle).toBe('caret');
		expect(s.window).toBe('7d');
		expect(s.expandPools).toBe(true);
		expect(s.hiddenPools).toEqual(['backup']);
		expect(useStore.getState().tracks.showPlatterIo).toBe(true);
	});

	it('keeps app version markers off by default and persists a change to the switch', async () => {
		useStore.setState({ dashboardSettingsOpen: true });
		render(<DashboardSettingsDrawer pools={pools} />);
		const toggle = screen.getByRole('switch', { name: 'App version markers' });
		expect(toggle).toHaveAttribute('aria-checked', 'false');
		fireEvent.click(toggle);
		expect(loadDashboardSettings().showVersionMarkers).toBe(true);
		await waitFor(() =>
			expect(api.putPreference).toHaveBeenCalledWith(
				'dashboard',
				expect.objectContaining({
					showVersionMarkers: true,
				}),
			),
		);
		fireEvent.click(toggle);
		expect(loadDashboardSettings().showVersionMarkers).toBe(false);
	});
});

describe('TrackConfigProvider', () => {
	function Probe() {
		const { tracks } = useTrackConfig();
		return <span>{tracks.nowMarkerStyle}</span>;
	}
	it('scopes panels to the provided options, and falls back to the shared ones', () => {
		const scoped = {
			tracks: { ...useStore.getState().tracks, nowMarkerStyle: 'caret' as const },
			setTrackConfig: vi.fn(),
		};
		render(
			<>
				<TrackConfigProvider value={scoped}>
					<Probe />
				</TrackConfigProvider>
				<Probe />
			</>,
		);
		expect(screen.getByText('caret')).toBeInTheDocument();
		expect(screen.getByText('line')).toBeInTheDocument();
	});
});

describe('StatCards', () => {
	beforeEach(reset);
	const disks = [{ id: 1, pool: 'tank', present: true, current_tier: 'spinning' }] as Disk[];
	const fleet: FleetPower = {
		from: 0,
		to: 1,
		drives: [
			{
				disk_id: 1,
				now: { reading: 'IDLE', since: 0, watts: 7.25, lower_bound: false },
				totals: {
					used_wh: 10,
					saved_wh: 30,
					no_standby_wh: 40,
					standby_seconds: 0,
					observed_seconds: 0,
					wakes: 0,
					caveats: [],
				},
				day: [],
			},
		],
	};
	const props = { drives: disks, stats: null, sleeping: 0, total: 1, asleep24h: 50 };

	it('renders the enabled cards in order and asks for estimates only when an estimate card is on', async () => {
		const get = vi.spyOn(api, 'getFleetPower').mockResolvedValue(fleet);
		const cards = [
			{ id: 'asleep-24h' as const, on: true },
			{ id: 'live-power' as const, on: true },
			{ id: 'saved-24h-est' as const, on: false },
		];
		render(<StatCards cards={cards} {...props} />);
		const labels = () =>
			[...screen.getByTestId('dashboard-stats').querySelectorAll('.eyebrow')].map(e => e.textContent);
		expect(labels()).toEqual(['ASLEEP · 24H', 'LIVE POWER']);
		expect(await screen.findByText('7.3')).toBeInTheDocument();
		expect(get).toHaveBeenCalledTimes(1);
		expect(get.mock.calls[0]![0]).not.toHaveProperty('estimate');
		get.mockRestore();
	});

	it('renders nothing with every card off', () => {
		const { container } = render(<StatCards cards={[{ id: 'live-power', on: false }]} {...props} />);
		expect(container).toBeEmptyDOMElement();
	});
});
