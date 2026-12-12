import type { TimelineSegment } from '@spinwatch/shared';
import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from '../../store';
import { CrosshairOverlay } from './CrosshairOverlay';
import { seriesFromSegments } from './lib/stateSeries';
import { HOUR } from './lib/timeWindow';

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

	it('keeps a readout wider than the room on either side inside the track', () => {
		const spy = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(200);
		setHover('g', 12 * HOUR);
		const { getByTestId } = render(
			<CrosshairOverlay group="g" window={win} width={300} series={seriesFromSegments(NO_SEGMENTS)} now={win.end} />,
		);
		// Line at 150, flipped left: 150 - 4 - 200 = -54 would clip, so it shifts 54px right.
		expect((getByTestId('crosshair').firstChild as HTMLElement).style.transform).toBe('translateX(54px)');
		spy.mockRestore();
	});

	it('wraps a readout wider than the whole track to the track’s width', () => {
		const spy = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(400);
		setHover('g', 12 * HOUR);
		const { getByTestId } = render(
			<CrosshairOverlay group="g" window={win} width={300} series={seriesFromSegments(NO_SEGMENTS)} now={win.end} />,
		);
		const readout = getByTestId('crosshair').firstChild as HTMLElement;
		expect(readout.style.width).toBe('300px');
		expect(readout.style.flexWrap).toBe('wrap');
		// Flipped at 150: its left edge would be 150 - 4 - 300; pulled to the track's.
		expect(readout.style.transform).toBe('translateX(154px)');
		spy.mockRestore();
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
});
