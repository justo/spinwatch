import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { TimelineSegment, TimelineProcessEvent, TimelineWakeEvent } from '@spinwatch/shared';
import { makeScale } from '../lib/timeWindow';
import { PowerStateTrack, type PowerTrackData } from './PowerStateTrack';
import { ProcessHoverProvider, useProcessHover } from '../ProcessHoverContext';
import { useStore } from '../../../store';

const seg = (startedAt: number, endedAt: number | null, state: string): TimelineSegment => ({
	startedAt,
	endedAt,
	state,
});

const win = { start: 0, end: 100 };
const scale = makeScale(win, 100);

describe('PowerStateTrack', () => {
	it('renders one band per pixel-quantized run', () => {
		const data: PowerTrackData = { segments: [seg(0, 50, 'active'), seg(50, 100, 'sleep')] };
		const { container } = render(
			<PowerStateTrack data={data} scale={scale} window={win} now={100} panelId="sda" trackId="power" />,
		);
		expect(container.querySelectorAll('[data-testid="power-band"]')).toHaveLength(2);
	});

	// A spin-up shorter than one pixel column has no midpoint to be sampled at, so
	// without the rescue pass it vanishes entirely — the failure the wake markers
	// used to paper over.
	it('still paints a sub-pixel spin-up rather than dropping it', () => {
		const data: PowerTrackData = { segments: [seg(0, 40, 'sleep'), seg(40, 40.2, 'active'), seg(40.2, 100, 'sleep')] };
		const { container } = render(
			<PowerStateTrack data={data} scale={scale} window={win} now={100} panelId="sda" trackId="power" />,
		);
		const states = [...container.querySelectorAll('[data-testid="power-band"]')].map(e => e.getAttribute('data-state'));
		expect(states).toContain('active');
	});

	// Bands must tile the track exactly: any gap is a hole in the recording, and
	// any overlap shifts a boundary off the device-pixel grid it is snapped to.
	it('tiles adjacent bands edge to edge with no gap', () => {
		const data: PowerTrackData = { segments: [seg(0, 50, 'active'), seg(50, 100, 'sleep')] };
		const { container } = render(
			<PowerStateTrack data={data} scale={scale} window={win} now={100} panelId="sda" trackId="power" />,
		);
		const bands = [...container.querySelectorAll('[data-testid="power-band"]')] as HTMLElement[];
		expect(bands.length).toBeGreaterThan(1);
		for (let i = 1; i < bands.length; i++) {
			const prevRight = parseFloat(bands[i - 1].style.left) + parseFloat(bands[i - 1].style.width);
			expect(prevRight).toBeCloseTo(parseFloat(bands[i].style.left), 6);
		}
	});

	it('paints a single unknown band when there is no data', () => {
		const data: PowerTrackData = { segments: [] };
		const { container } = render(
			<PowerStateTrack data={data} scale={scale} window={win} now={100} panelId="sda" trackId="power" />,
		);
		const bands = container.querySelectorAll('[data-testid="power-band"]');
		expect(bands).toHaveLength(1);
		expect(bands[0]!.getAttribute('data-state')).toBe('unknown');
	});

	it('spotlights the hovered process span by scrimming the rest', () => {
		const data: PowerTrackData = { segments: [seg(0, 100, 'active')] };
		const proc: TimelineProcessEvent = {
			id: 1,
			pool: 'tank',
			process: 'foobar',
			containerName: null,
			startedAt: 40,
			endedAt: 60,
			activeSeconds: 0,
			readCount: 0,
			writeCount: 0,
			open: false,
		};
		function Hover() {
			const { setHovered } = useProcessHover();
			return <button onClick={() => setHovered(proc)}>hover</button>;
		}
		const { container, getByText } = render(
			<ProcessHoverProvider>
				<Hover />
				<PowerStateTrack data={data} scale={scale} window={win} now={100} panelId="sda" trackId="power" />
			</ProcessHoverProvider>,
		);
		expect(container.querySelectorAll('[data-testid="power-dim"]')).toHaveLength(0);
		fireEvent.click(getByText('hover'));
		// left scrim [0,40] + right scrim [60,100]
		expect(container.querySelectorAll('[data-testid="power-dim"]')).toHaveLength(2);
	});

	describe('wake markers', () => {
		const wake = (
			at: number,
			waker: string,
			confidence: TimelineWakeEvent['confidence'] = 'high',
		): TimelineWakeEvent => ({
			at,
			waker,
			confidence,
		});
		const withWakes = (wakeEvents: TimelineWakeEvent[]): PowerTrackData => ({
			segments: [seg(0, 100, 'sleep')],
			wakeEvents,
		});

		it('paints a dot per wake in the window', () => {
			const { container } = render(
				<PowerStateTrack
					data={withWakes([wake(20, 'cron'), wake(70, 'smbd')])}
					scale={scale}
					window={win}
					now={100}
					panelId="sda"
					trackId="power"
				/>,
			);
			expect(container.querySelectorAll('[data-testid="wake-dot"]')).toHaveLength(2);
		});

		it('paints nothing when the caller passes no wakes', () => {
			const { container } = render(
				<PowerStateTrack
					data={{ segments: [seg(0, 100, 'sleep')] }}
					scale={scale}
					window={win}
					now={100}
					panelId="sda"
					trackId="power"
				/>,
			);
			expect(container.querySelectorAll('[data-testid="wake-dot"]')).toHaveLength(0);
		});

		it('opens a WOKE DISK tooltip naming the waker on hover, and closes it on leave', () => {
			const { container } = render(
				<PowerStateTrack
					data={withWakes([wake(20, 'foobar', 'medium')])}
					scale={scale}
					window={win}
					now={100}
					panelId="sda"
					trackId="power"
				/>,
			);
			const dot = container.querySelector('[data-testid="wake-dot"]')!;
			fireEvent.pointerEnter(dot, { pointerType: 'mouse' });
			const tip = screen.getByTestId('wake-tooltip');
			expect(tip).toHaveTextContent('WOKE DISK');
			expect(tip).toHaveTextContent('foobar');
			expect(tip).toHaveTextContent('medium');
			fireEvent.pointerLeave(dot, { pointerType: 'mouse' });
			expect(screen.queryByTestId('wake-tooltip')).toBeNull();
		});

		// Touch has no enter/leave pair, so the tap itself has to open the readout.
		it('opens the tooltip on a touch tap', () => {
			const { container } = render(
				<PowerStateTrack
					data={withWakes([wake(20, 'foobar')])}
					scale={scale}
					window={win}
					now={100}
					panelId="sda"
					trackId="power"
				/>,
			);
			fireEvent.pointerDown(container.querySelector('[data-testid="wake-dot"]')!, { pointerType: 'touch' });
			expect(screen.getByTestId('wake-tooltip')).toHaveTextContent('WOKE DISK');
		});

		it('folds pixel-adjacent wakes into one dot that lists them all', () => {
			const { container } = render(
				<PowerStateTrack
					data={withWakes([wake(30, 'cron'), wake(32, 'smbd')])}
					scale={scale}
					window={win}
					now={100}
					panelId="sda"
					trackId="power"
				/>,
			);
			const dots = container.querySelectorAll('[data-testid="wake-dot"]');
			expect(dots).toHaveLength(1);
			expect(dots[0].getAttribute('data-count')).toBe('2');
			fireEvent.pointerEnter(dots[0], { pointerType: 'mouse' });
			const tip = screen.getByTestId('wake-tooltip');
			expect(tip).toHaveTextContent('cron');
			expect(tip).toHaveTextContent('smbd');
		});
	});

	describe('crosshair highlight (useTimelineHover consumer)', () => {
		const data: PowerTrackData = { segments: [seg(0, 50, 'active'), seg(50, 100, 'sleep')] };
		const setView = (patch: Record<string, unknown>) =>
			useStore.setState(s => ({
				views: { ...s.views, g: { start: 0, end: 100, preset: null, hoverTime: null, hoverOrigin: null, ...patch } },
			}));

		beforeEach(() => useStore.setState({ views: {} }));

		it('does not highlight without a group (standalone track)', () => {
			const { container } = render(
				<PowerStateTrack data={data} scale={scale} window={win} now={100} panelId="sda" trackId="power" />,
			);
			expect(container.querySelectorAll('[data-testid="power-highlight"]')).toHaveLength(0);
		});

		it('highlights the one segment under the synced crosshair', () => {
			setView({ hoverTime: 70, hoverOrigin: { panel: 'sda', track: 'power' } });
			const { container } = render(
				<PowerStateTrack data={data} scale={scale} window={win} now={100} panelId="sda" trackId="power" group="g" />,
			);
			expect(container.querySelectorAll('[data-testid="power-highlight"]')).toHaveLength(1);
		});

		it('renders nothing when nobody hovers the group', () => {
			setView({ hoverTime: null });
			const { container } = render(
				<PowerStateTrack data={data} scale={scale} window={win} now={100} panelId="sda" trackId="power" group="g" />,
			);
			expect(container.querySelectorAll('[data-testid="power-highlight"]')).toHaveLength(0);
		});

		it('dims the highlight on a secondary panel (cursor elsewhere)', () => {
			setView({ hoverTime: 70, hoverOrigin: { panel: 'OTHER', track: 'power' } });
			const { container } = render(
				<PowerStateTrack data={data} scale={scale} window={win} now={100} panelId="sda" trackId="power" group="g" />,
			);
			const el = container.querySelector('[data-testid="power-highlight"]') as HTMLElement;
			expect(el).toBeTruthy();
			expect(Number(el.style.opacity)).toBeLessThan(0.1); // secondary < in-panel/here
		});
	});
});
