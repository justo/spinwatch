import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { makeScale, axisTicks, DAY } from '../lib/timeWindow';
import { TimeAxisTrack } from './TimeAxisTrack';

describe('TimeAxisTrack', () => {
	it('renders one mark per axis tick in the window', () => {
		const win = { start: 0, end: DAY };
		const width = 660;
		const scale = makeScale(win, width);
		const target = Math.max(4, Math.round(width / 110));
		const expected = axisTicks(win.start, win.end, target).length;

		const { container } = render(
			<TimeAxisTrack data={null} scale={scale} window={win} now={DAY * 2} panelId="sda" trackId="axis" />,
		);
		expect(container.querySelectorAll('[data-testid="axis-tick"]')).toHaveLength(expected);
	});

	it('labels the now edge when now falls inside the window', () => {
		const win = { start: 0, end: DAY };
		const { container, queryByTestId } = render(
			<TimeAxisTrack data={null} scale={makeScale(win, 660)} window={win} now={DAY} panelId="sda" trackId="axis" />,
		);
		expect(queryByTestId('axis-now')?.textContent).toBe('NOW');
		expect(container.querySelectorAll('[data-testid="axis-tick"]').length).toBeGreaterThan(0);
	});

	it('omits the now label when the window is panned into the past', () => {
		const win = { start: 0, end: DAY };
		const { queryByTestId } = render(
			<TimeAxisTrack data={null} scale={makeScale(win, 660)} window={win} now={DAY * 2} panelId="sda" trackId="axis" />,
		);
		expect(queryByTestId('axis-now')).toBeNull();
	});
});
