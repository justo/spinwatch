import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { TimelineProcessEvent } from '@spinwatch/shared';
import { makeScale } from '../lib/timeWindow';
import { ProcessActivityTrack, processTrackHeight, PROCESS_LANE_H } from './ProcessActivityTrack';
import { TimelineInteractionProvider } from '../hooks/useTimelineInteractions';

const win = { start: 0, end: 100 };
const scale = makeScale(win, 100);

const ev = (
	id: number,
	startedAt: number,
	endedAt: number | null,
	over: Partial<TimelineProcessEvent> = {},
): TimelineProcessEvent => ({
	id,
	pool: 'tank',
	process: 'foobar',
	containerName: null,
	dataset: null,
	startedAt,
	endedAt,
	activeSeconds: 0,
	readCount: 3,
	writeCount: 1,
	open: endedAt === null,
	...over,
});

const renderTrack = (data: TimelineProcessEvent[], onEmit = vi.fn()) =>
	render(
		<TimelineInteractionProvider onEmit={onEmit}>
			<ProcessActivityTrack data={data} scale={scale} window={win} now={100} panelId="sda" trackId="process" />
		</TimelineInteractionProvider>,
	);

describe('ProcessActivityTrack', () => {
	it('renders one bar per session', () => {
		const { container } = renderTrack([ev(1, 0, 40), ev(2, 60, 90)]);
		expect(container.querySelectorAll('[data-testid="process-bar"]')).toHaveLength(2);
	});

	it('opens a bar-anchored tooltip on hover and closes it on leave', () => {
		const { container } = renderTrack([ev(1, 0, 40, { containerName: 'pool2-app' })]);
		const bar = container.querySelector('[data-testid="process-bar"]')!;
		fireEvent.mouseEnter(bar);
		expect(screen.getByTestId('process-tooltip')).toHaveTextContent('pool2-app');
		fireEvent.mouseLeave(bar);
		expect(screen.queryByTestId('process-tooltip')).toBeNull();
	});

	it('emits an app-level event on click', () => {
		const onEmit = vi.fn();
		const { container } = renderTrack([ev(7, 0, 40)], onEmit);
		fireEvent.click(container.querySelector('[data-testid="process-bar"]')!);
		expect(onEmit).toHaveBeenCalledWith({
			trackId: 'process',
			panelId: 'sda',
			kind: 'click',
			datum: expect.objectContaining({ id: 7 }),
		});
	});

	it('grows height with overlapping lanes', () => {
		expect(processTrackHeight([ev(1, 0, 40)])).toBe(PROCESS_LANE_H);
		expect(processTrackHeight([ev(1, 0, 40), ev(2, 10, 50)])).toBeGreaterThan(PROCESS_LANE_H);
	});
});
