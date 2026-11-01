import { describe, it, expect } from 'vitest';
import { TIMELINE_TRACKS } from './registry';

describe('TIMELINE_TRACKS', () => {
	it('stacks power, platter, activity, process, then the axis', () => {
		expect(TIMELINE_TRACKS.map(t => t.id)).toEqual(['power', 'platter', 'sparkline', 'process', 'axis']);
	});

	it('keeps power and axis always visible; gates the rest behind track toggles', () => {
		const byId = Object.fromEntries(TIMELINE_TRACKS.map(t => [t.id, t]));
		expect(byId.power!.alwaysVisible).toBe(true);
		expect(byId.axis!.alwaysVisible).toBe(true);
		expect(byId.sparkline!.toggleKey).toBe('showSparkline');
		expect(byId.process!.toggleKey).toBe('showProcessEvents');
		expect(byId.platter!.toggleKey).toBe('showPlatterIo');
	});
});
