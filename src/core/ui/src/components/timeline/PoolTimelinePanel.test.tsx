import { describe, it, expect, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { TimelineSegment, TimelineProcessEvent } from '@spinwatch/shared';
import type { Disk } from '../../api';
import { GENERIC_PROFILE } from '../../test/profileFixture';
import { selectView, useStore } from '../../store';
import { HOUR } from './lib/timeWindow';
import { POOL_UNKNOWN_KEY, POOL_UNKNOWN_LABEL } from './lib/pools';
import { PoolTimelinePanel } from './PoolTimelinePanel';
import { seriesFromSegments } from './lib/stateSeries';

const NOW = 1_000 * HOUR;

const seg = (startedAt: number, endedAt: number | null, state: string): TimelineSegment => ({
	startedAt,
	endedAt,
	state,
});

const disk = (id: number, device: string, serial: string, pool: string | null, present = true): Disk =>
	({ id, device, serial, pool, label: device, model: 'WDC WD4003FFBX', present, profile: GENERIC_PROFILE }) as Disk;

function seed(serial: string, segments: TimelineSegment[]) {
	useStore.setState(s => ({ stateSeries: { ...s.stateSeries, [serial]: seriesFromSegments(segments) } }));
}

describe('PoolTimelinePanel', () => {
	beforeEach(() => {
		localStorage.clear();
		useStore.setState({ stateSeries: {}, views: {}, activityByPool: {}, wakes: null });
	});

	const base = { group: 'g', now: NOW, activePreset: '24h' };

	// #286: a pulled drive keeps its open membership, so it stayed in this count
	// and the pool advertised more disks than the machine holds.
	it('counts only reported disks and keeps the other drive’s history without live controls', () => {
		seed('SER-1', [seg(NOW - 24 * HOUR, null, 'active')]);
		seed('SER-2', [seg(NOW - 24 * HOUR, null, 'active')]);
		render(
			<PoolTimelinePanel
				{...base}
				pool="tank"
				defaultOpen
				drives={[disk(1, '/dev/sda', 'SER-1', 'tank'), disk(2, '/dev/sdb', 'SER-2', 'tank', false)]}
			/>,
		);

		const header = screen.getByTestId('panel-header');
		expect(within(header).getByText('1 disk')).toBeInTheDocument();
		expect(header).not.toHaveTextContent(/missing/);
		expect(within(header).getByLabelText('Sleep disk')).toBeInTheDocument();
		const row = screen.getByText('/dev/sdb').closest('.dtp-diskrow');
		expect(row).toHaveTextContent('not reported');
		expect(row).not.toHaveTextContent('active');
		expect(row?.querySelector('button[aria-label="Sleep disk"]')).toBeNull();
		expect(document.querySelector('[data-track-id="disk:SER-2"]')).toBeInTheDocument();
	});

	it('renders the pool aggregate band and header stats for a real pool', () => {
		seed('SER-1', [seg(NOW - 24 * HOUR, null, 'active')]);
		const { container } = render(
			<PoolTimelinePanel {...base} pool="tank" drives={[disk(1, '/dev/sda', 'SER-1', 'tank')]} />,
		);

		expect(screen.getByText('tank')).toBeInTheDocument();
		expect(container.querySelector('[data-track-id="power"]')).not.toBeNull();
		expect(within(screen.getByTestId('panel-header')).getByText(/asleep/)).toBeInTheDocument();
	});

	describe('wake counts', () => {
		const gap: TimelineSegment[] = [
			seg(NOW - 24 * HOUR, NOW - 2 * HOUR, 'standby'),
			seg(NOW - 2 * HOUR, NOW - HOUR, 'unreadable'),
			seg(NOW - HOUR, null, 'active'),
		];
		const counts = (c: HTMLElement) =>
			[...c.querySelectorAll('[title="Spin-ups from sleep in the visible window"] b')].map(b => b.textContent);
		const renderPool = () => {
			seed('SER-1', gap);
			seed('SER-2', [seg(NOW - 24 * HOUR, null, 'standby')]);
			return render(
				<PoolTimelinePanel
					{...base}
					pool="tank"
					defaultOpen
					drives={[disk(1, '/dev/sda', 'SER-1', 'tank'), disk(2, '/dev/sdb', 'SER-2', 'tank')]}
				/>,
			).container;
		};

		it('counts a recorded wake across an unreadable check, which stays on the bar', () => {
			const woken_at = (NOW - HOUR) / 1000;
			useStore.setState({
				wakes: {
					range: { start: 0, end: Infinity },
					events: [{ id: 1, woken_at, pool: 'tank', disk_ids: [1] }],
				},
			});
			const c = renderPool();
			expect(counts(c)).toEqual(['1', '1', '0']);
			expect(c.querySelector('[data-track-id="disk:SER-1"] [data-state="unreadable"]')).not.toBeNull();
		});

		it('reads —, not 0, while the wakes are unknown', () => {
			expect(counts(renderPool())).toEqual(['—', '—', '—']);
		});
	});

	describe('live / follow (#188)', () => {
		const view = () => selectView('g')(useStore.getState())!;
		const renderPool = () => {
			seed('SER-1', [seg(NOW - 24 * HOUR, null, 'active')]);
			render(<PoolTimelinePanel {...base} pool="tank" drives={[disk(1, '/dev/sda', 'SER-1', 'tank')]} />);
			return screen.getByTestId('live-follow');
		};

		it('jumps a trailing window back to now and starts following', () => {
			useStore.getState().setView('g', { start: NOW - 26 * HOUR, end: NOW - 2 * HOUR, preset: '24h', follow: false });
			const button = renderPool();
			fireEvent.click(button);
			expect(view()).toMatchObject({ start: NOW - 24 * HOUR, end: NOW, follow: true });
			expect(button).toHaveAttribute('aria-pressed', 'true');
		});

		it('turns follow off on a second press without moving the window', () => {
			const button = renderPool();
			fireEvent.click(button);
			const { start, end } = view();
			fireEvent.click(button);
			expect(view()).toMatchObject({ start, end, follow: false });
			expect(button).toHaveAttribute('aria-pressed', 'false');
		});

		it('clears follow on a keyboard pan and on a keyboard zoom', async () => {
			const button = renderPool();
			for (const key of ['ArrowLeft', '+']) {
				fireEvent.click(button);
				expect(view().follow).toBe(true);
				fireEvent.keyDown(screen.getByRole('group'), { key });
				// Gesture commits are rAF-coalesced.
				await act(() => new Promise<void>(r => requestAnimationFrame(() => r())));
				expect(view().follow).toBe(false);
			}
		});
	});

	describe('the Unknown bucket (isPool=false)', () => {
		const renderBucket = () => {
			seed('SER-9', [seg(NOW - 24 * HOUR, null, 'sleep')]);
			return render(
				<PoolTimelinePanel
					{...base}
					pool={POOL_UNKNOWN_KEY}
					label={POOL_UNKNOWN_LABEL}
					isPool={false}
					drives={[disk(9, '/dev/sdz', 'SER-9', null)]}
				/>,
			);
		};

		it('renders under the Unknown heading with its per-disk row', () => {
			renderBucket();
			expect(screen.getByText(POOL_UNKNOWN_LABEL)).toBeInTheDocument();
			// The sentinel key is an internal lookup, never shown.
			expect(screen.queryByText(POOL_UNKNOWN_KEY)).toBeNull();
			expect(screen.getByText('/dev/sdz')).toBeInTheDocument();
		});

		it('draws no pool-level aggregate band', () => {
			const { container } = renderBucket();
			// Unrelated disks folded into one bar would state a relationship that does
			// not exist. The per-disk track is still there.
			expect(container.querySelector('[data-track-id="power"]')).toBeNull();
			expect(container.querySelector('[data-track-id="disk:SER-9"]')).not.toBeNull();
		});

		it('drops the pool-level header stats, keeping the per-disk ones', () => {
			renderBucket();
			const header = within(screen.getByTestId('panel-header'));
			expect(header.queryByText(/asleep/)).toBeNull();
			expect(header.queryByText(/wakes/)).toBeNull();
			// "Sleep pool" is the bulk button's wording; each disk row keeps its own.
			expect(screen.queryByLabelText('Sleep pool')).toBeNull();
			expect(screen.getByLabelText('Sleep disk')).toBeInTheDocument();
		});

		it('drops the pool-keyed PROCESSES and ACTIVITY tracks', () => {
			const { container } = renderBucket();
			expect(container.querySelector('[data-track-id="process"]')).toBeNull();
			expect(container.querySelector('[data-track-id="sparkline"]')).toBeNull();
		});

		it('cannot pick up activity belonging to a pool that shares its heading', () => {
			// A real pool may legitimately be named "Unknown"; its activity is stored
			// under that name, and the bucket's sentinel key must not reach it.
			const activity = [{ id: 1, pool: 'Unknown', process: 'smbd' }] as unknown as TimelineProcessEvent[];
			useStore.setState({ activityByPool: { Unknown: activity } });
			const { container } = renderBucket();
			expect(container.querySelector('[data-track-id="process"]')).toBeNull();
		});

		it('still keeps the shared window chrome and the time axis', () => {
			const { container } = renderBucket();
			expect(container.querySelector('[data-track-id="axis"]')).not.toBeNull();
			expect(screen.getByTestId('live-follow')).toBeInTheDocument();
		});
	});
});
