import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { makeScale } from '../lib/timeWindow';
import { PlatterIoTrack } from './PlatterIoTrack';

const MIN = 60_000;
const win = { start: 0, end: 30 * MIN };
const scale = makeScale(win, 90);

const point = (at: number, writes: number) => ({
	at,
	reads: 0,
	writes,
	sectorsRead: 0,
	sectorsWritten: writes * 8,
	measured: 1,
	reset: 0,
});

describe('PlatterIoTrack', () => {
	it('tells busy, idle and unsampled apart', () => {
		const data = {
			stepMs: MIN,
			bucketMs: MIN,
			recordedTo: null,
			points: [point(0, 0), point(MIN, 0), point(2 * MIN, 12)],
		};
		const { getAllByTestId } = render(
			<PlatterIoTrack data={data} scale={scale} window={win} now={win.end} panelId="SERIAL123" trackId="platter" />,
		);
		const runs = getAllByTestId('platter-run').map(r => r.getAttribute('data-measured'));
		expect(runs).toEqual(['1', '0']);
		const bars = getAllByTestId('platter-bar');
		expect(bars).toHaveLength(1);
		expect(bars[0]!.getAttribute('title')).toBe('Platter: 0 reads · 12 writes · 48.0 KB');
	});
});
