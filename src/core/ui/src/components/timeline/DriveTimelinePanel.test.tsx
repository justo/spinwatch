import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { TimelineSegment } from '@spinwatch/shared';
import { useStore, selectView } from '../../store';
import { HOUR, DAY } from './lib/timeWindow';
import { DriveTimelinePanel } from './DriveTimelinePanel';
import { seriesFromSegments } from './lib/stateSeries';

const NOW = 1_000 * HOUR;

const seg = (startedAt: number, endedAt: number | null, state: string): TimelineSegment => ({
	startedAt,
	endedAt,
	state,
});

function seed(serial: string, segments: TimelineSegment[]) {
	useStore.setState(s => ({ stateSeries: { ...s.stateSeries, [serial]: seriesFromSegments(segments) } }));
}

describe('DriveTimelinePanel', () => {
	beforeEach(() => {
		localStorage.clear();
		useStore.setState({ stateSeries: {}, views: {}, activityByPool: {} });
	});

	const props = {
		diskId: 1,
		dev: '/dev/sda',
		pool: 'tank',
		model: 'WDC WD4003FFBX',
		size: '3.6T',
		now: NOW,
		activePreset: '24h',
	};

	it('renders header, power bands and the axis for a drive with history', () => {
		seed('SDA-1', [seg(NOW - 24 * HOUR, NOW - 2 * HOUR, 'sleep'), seg(NOW - 2 * HOUR, null, 'active')]);
		const { container } = render(<DriveTimelinePanel serial="SDA-1" group="g" {...props} />);

		expect(screen.getByText('/dev/sda')).toBeInTheDocument();
		expect(container.querySelectorAll('[data-testid="power-band"]').length).toBeGreaterThan(0);
		expect(container.querySelectorAll('[data-testid="axis-tick"]').length).toBeGreaterThan(0);
	});

	it('renders the process track, not the disabled activity sparkline', () => {
		seed('SDA-1', [seg(NOW - 24 * HOUR, null, 'active')]);
		useStore.setState(s => ({
			activityByPool: {
				...s.activityByPool,
				tank: [
					{
						id: 1,
						pool: 'tank',
						process: 'rsync',
						rawProcess: null,
						knownCause: null,
						identityId: null,
						containerName: null,
						containerImage: null,
						composeProject: null,
						composeService: null,
						dataset: null,
						startedAt: NOW - 6 * HOUR,
						endedAt: NOW - 4 * HOUR,
						activeSeconds: 600,
						readCount: 9,
						writeCount: 2,
						open: false,
					},
				],
			},
		}));
		const { container } = render(<DriveTimelinePanel serial="SDA-1" group="g" {...props} />);
		expect(container.querySelectorAll('[data-testid="process-bar"]')).toHaveLength(1);
		expect(container.querySelectorAll('[data-testid="spark-bar"]')).toHaveLength(0);
	});

	it('renders the EmptyState when the drive has no history', () => {
		const { container } = render(<DriveTimelinePanel serial="SDA-MISSING" group="g" {...props} />);
		expect(screen.getByText('no history yet')).toBeInTheDocument();
		expect(container.querySelectorAll('[data-testid="power-band"]')).toHaveLength(0);
	});

	it('seeds the group view from the initial preset on mount', () => {
		seed('SDA-1', [seg(NOW - 24 * HOUR, null, 'active')]);
		render(<DriveTimelinePanel serial="SDA-1" group="g" {...props} />);
		const v = selectView('g')(useStore.getState());
		expect(v?.preset).toBe('24h');
		expect(v && v.end - v.start).toBe(24 * HOUR);
	});

	it('commits a new window when a preset chip is clicked', () => {
		seed('SDA-1', [seg(NOW - 24 * HOUR, null, 'active')]);
		render(<DriveTimelinePanel serial="SDA-1" group="g" {...props} />);
		fireEvent.click(screen.getByText('7D'));
		const v = selectView('g')(useStore.getState());
		expect(v?.preset).toBe('7d');
		expect(v && v.end - v.start).toBe(7 * DAY);
	});

	describe('live / follow (#188)', () => {
		const trailing = () =>
			useStore.setState(s => ({
				views: {
					...s.views,
					g: {
						start: NOW - 26 * HOUR,
						end: NOW - 2 * HOUR,
						preset: '24h',
						hoverTime: null,
						hoverOrigin: null,
						follow: false,
					},
				},
			}));

		it('flags a trailing window as history', () => {
			seed('SDA-1', [seg(NOW - 24 * HOUR, null, 'active')]);
			trailing();
			render(<DriveTimelinePanel serial="SDA-1" group="g" {...props} />);
			expect(screen.getByTestId('history-badge')).toBeInTheDocument();
		});

		it('jumps a trailing window back to now and starts following', () => {
			seed('SDA-1', [seg(NOW - 24 * HOUR, null, 'active')]);
			trailing();
			render(<DriveTimelinePanel serial="SDA-1" group="g" {...props} />);
			fireEvent.click(screen.getByTestId('live-follow'));
			const v = selectView('g')(useStore.getState());
			expect(v?.end).toBe(NOW);
			expect(v && v.end - v.start).toBe(24 * HOUR);
			expect(v?.follow).toBe(true);
			expect(screen.getByTestId('live-follow')).toHaveAttribute('aria-pressed', 'true');
			expect(screen.queryByTestId('history-badge')).toBeNull();
		});

		it('turns follow off on a second press without moving the window', () => {
			seed('SDA-1', [seg(NOW - 24 * HOUR, null, 'active')]);
			render(<DriveTimelinePanel serial="SDA-1" group="g" {...props} />);
			const btn = screen.getByTestId('live-follow');
			fireEvent.click(btn);
			const before = selectView('g')(useStore.getState());
			fireEvent.click(btn);
			const after = selectView('g')(useStore.getState());
			expect(after?.follow).toBe(false);
			expect(after && { start: after.start, end: after.end }).toEqual(
				before && { start: before.start, end: before.end },
			);
			expect(btn).toHaveAttribute('aria-pressed', 'false');
		});

		it('clears follow on a keyboard pan and on a keyboard zoom', async () => {
			seed('SDA-1', [seg(NOW - 24 * HOUR, null, 'active')]);
			render(<DriveTimelinePanel serial="SDA-1" group="g" {...props} />);
			const surface = screen.getByRole('group');
			for (const key of ['ArrowLeft', '+']) {
				fireEvent.click(screen.getByTestId('live-follow'));
				expect(selectView('g')(useStore.getState())?.follow).toBe(true);
				fireEvent.keyDown(surface, { key });
				// Gesture commits are rAF-coalesced.
				await act(() => new Promise<void>(r => requestAnimationFrame(() => r())));
				expect(selectView('g')(useStore.getState())?.follow).toBe(false);
			}
		});
	});
});
