import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import { rawToTimelineState, type TimelineSegment } from '@spinwatch/shared';
import { TimeFormatProvider } from '../../hooks/useTimeFormat';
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
	afterEach(() => localStorage.removeItem('timeFormat'));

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

	it('labels low-power STANDBY_Y as LOW POWER', () => {
		setHover('g', 12 * HOUR);
		const state = rawToTimelineState('STANDBY_Y', 'low_power');
		const series = seriesFromSegments([{ startedAt: 10 * HOUR, endedAt: 14 * HOUR, state }]);
		const { getByTestId } = render(
			<CrosshairOverlay group="g" window={win} width={240} series={series} now={win.end} />,
		);
		expect(getByTestId('crosshair')).toHaveTextContent('LOW POWER');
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

	it.each(['12h', '24h'])('shows seconds at one pixel per second with a %s clock', format => {
		localStorage.setItem('timeFormat', format);
		const date = new Date(2026, 0, 15, 13, 4, 20, 999);
		const hoverTime = date.getTime();
		const width = 600;
		const end = hoverTime + 60_000;
		const start = end - width * 1000;
		const props = { group: 'g', width, series: seriesFromSegments(NO_SEGMENTS), now: end };
		const clock: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hour12: format === '12h' };
		setHover('g', hoverTime);
		const { getByText, rerender } = render(<CrosshairOverlay {...props} window={{ start: start - 1, end }} />, {
			wrapper: TimeFormatProvider,
		});
		expect(getByText(date.toLocaleTimeString([], clock))).toBeVisible();
		rerender(<CrosshairOverlay {...props} window={{ start, end }} />);
		expect(getByText(date.toLocaleTimeString([], { ...clock, second: '2-digit' }))).toBeVisible();
	});
});
