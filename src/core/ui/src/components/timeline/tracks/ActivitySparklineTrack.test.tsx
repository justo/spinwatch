import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import type { TimelineProcessEvent } from '@spinwatch/shared';
import { makeScale } from '../lib/timeWindow';
import { ActivitySparklineTrack } from './ActivitySparklineTrack';

const win = { start: 0, end: 100 };
const scale = makeScale(win, 90);

const ev = (id: number, startedAt: number, endedAt: number | null): TimelineProcessEvent => ({
	id,
	pool: 'tank',
	process: 'rsync',
	rawProcess: null,
	knownCause: null,
	identityId: null,
	containerImage: null,
	composeProject: null,
	composeService: null,
	dataset: null,
	containerName: null,
	startedAt,
	endedAt,
	activeSeconds: 0,
	readSeconds: 0,
	writeSeconds: 0,
	open: endedAt === null,
});

describe('ActivitySparklineTrack', () => {
	it('renders a bar per active bucket', () => {
		const { container } = render(
			<ActivitySparklineTrack
				data={[ev(1, 0, 100)]}
				scale={scale}
				window={win}
				now={100}
				panelId="sda"
				trackId="sparkline"
			/>,
		);
		expect(container.querySelectorAll('[data-testid="spark-bar"]').length).toBeGreaterThan(0);
	});

	it('renders nothing when there is no activity', () => {
		const { container } = render(
			<ActivitySparklineTrack data={[]} scale={scale} window={win} now={100} panelId="sda" trackId="sparkline" />,
		);
		expect(container.querySelectorAll('[data-testid="spark-bar"]')).toHaveLength(0);
	});
});
