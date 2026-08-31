import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { TimelineSegment } from '@spinwatch/shared';
import { useStore, selectView } from '../../store';
import { HOUR, DAY } from './lib/timeWindow';
import { DriveTimelinePanel } from './DriveTimelinePanel';

const NOW = 1_000 * HOUR;

const seg = (startedAt: number, endedAt: number | null, state: string): TimelineSegment => ({
	startedAt,
	endedAt,
	state,
});

function seed(serial: string, segments: TimelineSegment[]) {
	useStore.setState(s => ({ history: { ...s.history, [serial]: { segments, wakeEvents: [] } } }));
}

describe('DriveTimelinePanel', () => {
	beforeEach(() => useStore.setState({ history: {}, views: {}, activityByPool: {} }));

	const props = { dev: '/dev/sda', pool: 'tank', model: 'WDC WD4003FFBX', size: '3.6T', now: NOW, activePreset: '24h' };

	it('renders header, power bands and the axis for a drive with history', () => {
		seed('SDA-1', [seg(NOW - 24 * HOUR, NOW - 2 * HOUR, 'sleep'), seg(NOW - 2 * HOUR, null, 'active')]);
		const { container } = render(<DriveTimelinePanel serial="SDA-1" group="g" {...props} />);

		expect(screen.getByText('/dev/sda')).toBeInTheDocument();
		expect(container.querySelectorAll('[data-testid="power-band"]').length).toBeGreaterThan(0);
		expect(container.querySelectorAll('[data-testid="axis-tick"]').length).toBeGreaterThan(0);
	});

	it('renders the activity + process tracks from pool activity', () => {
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
		expect(container.querySelectorAll('[data-testid="spark-bar"]').length).toBeGreaterThan(0);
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

	it('jumps a trailing window back to now', () => {
		seed('SDA-1', [seg(NOW - 24 * HOUR, null, 'active')]);
		// Pre-seed a trailing (history) window so the "now ⇥" control shows.
		useStore.setState(s => ({
			views: {
				...s.views,
				g: { start: NOW - 26 * HOUR, end: NOW - 2 * HOUR, preset: '24h', hoverTime: null, hoverOrigin: null },
			},
		}));
		render(<DriveTimelinePanel serial="SDA-1" group="g" {...props} />);
		fireEvent.click(screen.getByText('now ⇥'));
		const v = selectView('g')(useStore.getState());
		expect(v?.end).toBe(NOW);
		expect(v && v.end - v.start).toBe(24 * HOUR);
	});
});
