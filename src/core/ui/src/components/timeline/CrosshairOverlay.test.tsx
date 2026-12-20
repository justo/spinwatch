import { describe, it, expect, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import type { TimelineSegment } from '@spinwatch/shared';
import { useStore } from '../../store';
import { HOUR } from './lib/timeWindow';
import { CrosshairOverlay } from './CrosshairOverlay';
import { seriesFromSegments } from './lib/stateSeries';

const win = { start: 0, end: 24 * HOUR };
const NO_SEGMENTS: TimelineSegment[] = [];

function setHover(group: string, hoverTime: number | null) {
	useStore.setState(s => ({
		views: {
			...s.views,
			[group]: { start: win.start, end: win.end, preset: null, hoverTime, hoverOrigin: null, follow: false },
		},
	}));
}

describe('CrosshairOverlay', () => {
	beforeEach(() => useStore.setState({ views: {} }));

	it('renders the crosshair at the hover instant within the window', () => {
		setHover('g', 12 * HOUR);
		const { container } = render(
			<CrosshairOverlay group="g" window={win} width={240} series={seriesFromSegments(NO_SEGMENTS)} now={win.end} />,
		);
		const line = container.querySelector('[data-testid="crosshair"]') as HTMLElement;
		expect(line).toBeInTheDocument();
		// Midway through the window lands midway across the track.
		expect(parseFloat(line.style.left) / 240).toBeCloseTo(0.5, 1);
	});

	it('renders nothing when there is no hover time', () => {
		setHover('g', null);
		const { container } = render(
			<CrosshairOverlay group="g" window={win} width={240} series={seriesFromSegments(NO_SEGMENTS)} now={win.end} />,
		);
		expect(container.querySelector('[data-testid="crosshair"]')).toBeNull();
	});

	it('renders nothing when the hover time is outside the window', () => {
		setHover('g', 48 * HOUR);
		const { container } = render(
			<CrosshairOverlay group="g" window={win} width={240} series={seriesFromSegments(NO_SEGMENTS)} now={win.end} />,
		);
		expect(container.querySelector('[data-testid="crosshair"]')).toBeNull();
	});

	it('reports the power state under the cursor', () => {
		setHover('g', 12 * HOUR);
		const segments: TimelineSegment[] = [{ startedAt: 10 * HOUR, endedAt: 14 * HOUR, state: 'active' }];
		const { getByTestId } = render(
			<CrosshairOverlay group="g" window={win} width={240} series={seriesFromSegments(segments)} now={win.end} />,
		);
		expect(getByTestId('crosshair')).toHaveTextContent('ACTIVE');
	});

	it('shows the duration of the hovered segment', () => {
		const segments: TimelineSegment[] = [{ startedAt: 10 * HOUR, endedAt: 10 * HOUR + 48 * 60_000, state: 'standby' }];
		setHover('g', 10 * HOUR + 60_000);
		const { getByTestId } = render(
			<CrosshairOverlay group="g" window={win} width={240} series={seriesFromSegments(segments)} now={win.end} />,
		);
		expect(getByTestId('crosshair-duration')).toHaveTextContent('48m');
	});

	it('measures an ongoing segment up to now', () => {
		setHover('g', 12 * HOUR);
		const segments: TimelineSegment[] = [{ startedAt: 10 * HOUR, endedAt: null, state: 'active' }];
		const { getByTestId } = render(
			<CrosshairOverlay group="g" window={win} width={240} series={seriesFromSegments(segments)} now={13 * HOUR} />,
		);
		expect(getByTestId('crosshair-duration')).toHaveTextContent('3h');
	});

	it('falls back to NO DATA where no segment covers the cursor', () => {
		setHover('g', 12 * HOUR);
		const segments: TimelineSegment[] = [{ startedAt: 0, endedAt: 2 * HOUR, state: 'sleep' }];
		const { getByTestId } = render(
			<CrosshairOverlay group="g" window={win} width={240} series={seriesFromSegments(segments)} now={win.end} />,
		);
		expect(getByTestId('crosshair')).toHaveTextContent('NO DATA');
	});

	it('shows seconds only once the zoom resolves them', () => {
		setHover('g', 20_000);
		const props = { group: 'g', width: 600, series: seriesFromSegments(NO_SEGMENTS), now: win.end };
		const { getByTestId, rerender } = render(<CrosshairOverlay {...props} window={win} />);
		expect(getByTestId('crosshair')).not.toHaveTextContent(/:\d\d:20/);
		rerender(<CrosshairOverlay {...props} window={{ start: 0, end: 5 * 60_000 }} />);
		expect(getByTestId('crosshair')).toHaveTextContent(/:\d\d:20/);
	});
});
