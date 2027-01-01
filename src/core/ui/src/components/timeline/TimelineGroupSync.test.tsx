import { describe, it, expect, beforeEach } from 'vitest';
import { render, act } from '@testing-library/react';
import { makeDisk } from '../../test/diskFixture';
import { useStore, selectView } from '../../store';
import { HOUR } from './lib/timeWindow';
import { PoolTimelinePanel } from './PoolTimelinePanel';
import { seriesFromSegments } from './lib/stateSeries';
import {
	TimelineGroupProvider,
	useGroupController,
	createGroupController,
	type TimelineGroupController,
} from './TimelineGroupProvider';

const NOW = 1_000 * HOUR;

const panel = (pool: string) => (
	<PoolTimelinePanel pool={pool} drives={[makeDisk({ serial: pool, pool })]} group="dash" now={NOW} />
);

// Captures the controller the provider hands its children (the same instance the
// panels register their layers with).
function Probe({ onReady }: { onReady: (c: TimelineGroupController) => void }) {
	const fallback = createGroupController();
	onReady(useGroupController(fallback));
	return null;
}

const nextFrame = () => act(() => new Promise<void>(r => requestAnimationFrame(() => r())));

describe('Timeline group sync', () => {
	beforeEach(() => {
		localStorage.clear();
		const series = seriesFromSegments([{ startedAt: NOW - 24 * HOUR, endedAt: null, state: 'active' }]);
		useStore.setState({ stateSeries: { tank: series, pool2: series }, views: {}, activityByPool: {} });
	});

	it('panels in one group share a single committed window', () => {
		render(
			<TimelineGroupProvider>
				{panel('tank')}
				{panel('pool2')}
			</TimelineGroupProvider>,
		);
		const view = selectView('dash')(useStore.getState());
		expect(view?.preset).toBe('24h');
		expect(view && view.end - view.start).toBe(24 * HOUR);
		expect(Object.keys(useStore.getState().views)).toEqual(['dash']);
	});

	it("a drag on the group controller slides every panel's scroll layer", async () => {
		let controller: TimelineGroupController | null = null;
		const { container } = render(
			<TimelineGroupProvider>
				<Probe
					onReady={c => {
						controller = c;
					}}
				/>
				{panel('tank')}
				{panel('pool2')}
			</TimelineGroupProvider>,
		);

		act(() => controller!.setDragOffset(33));
		await nextFrame();

		const layers = container.querySelectorAll('[data-testid="scroll-layer"]');
		expect(layers).toHaveLength(2);
		layers.forEach(l => expect((l as HTMLElement).style.getPropertyValue('--dtp-pan')).toBe('33px'));

		act(() => controller!.setDragOffset(0)); // release resets all
		layers.forEach(l => expect((l as HTMLElement).style.getPropertyValue('--dtp-pan')).toBe('0px'));
	});
});
