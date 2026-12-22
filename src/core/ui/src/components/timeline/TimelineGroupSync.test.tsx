import { describe, it, expect, beforeEach } from 'vitest';
import { render, act } from '@testing-library/react';
import type { TimelineSegment } from '@spinwatch/shared';
import { useStore, selectView } from '../../store';
import { HOUR } from './lib/timeWindow';
import { DriveTimelinePanel } from './DriveTimelinePanel';
import { seriesFromSegments } from './lib/stateSeries';
import {
	TimelineGroupProvider,
	useGroupController,
	createGroupController,
	type TimelineGroupController,
} from './TimelineGroupProvider';

const NOW = 1_000 * HOUR;
const seg = (startedAt: number, endedAt: number | null, state: string): TimelineSegment => ({
	startedAt,
	endedAt,
	state,
});

function seed(serial: string, segments: TimelineSegment[]) {
	useStore.setState(s => ({ stateSeries: { ...s.stateSeries, [serial]: seriesFromSegments(segments) } }));
}

const props = { diskId: 1, dev: '/dev/sda', pool: 'tank', now: NOW, activePreset: '24h' as const };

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
		useStore.setState({ stateSeries: {}, views: {}, activityByPool: {} });
	});

	it('panels in one group share a single committed window', () => {
		seed('A', [seg(NOW - 24 * HOUR, null, 'active')]);
		seed('B', [seg(NOW - 24 * HOUR, null, 'active')]);
		render(
			<TimelineGroupProvider>
				<DriveTimelinePanel serial="A" group="dash" {...props} />
				<DriveTimelinePanel serial="B" group="dash" {...props} />
			</TimelineGroupProvider>,
		);
		// One shared view-state entry, seeded once for the group.
		expect(selectView('dash')(useStore.getState())).toBeTruthy();
		expect(Object.keys(useStore.getState().views)).toEqual(['dash']);
	});

	it("a drag on the group controller slides every panel's scroll layer", async () => {
		seed('A', [seg(NOW - 24 * HOUR, null, 'active')]);
		seed('B', [seg(NOW - 24 * HOUR, null, 'active')]);
		let controller: TimelineGroupController | null = null;
		const { container } = render(
			<TimelineGroupProvider>
				<Probe
					onReady={c => {
						controller = c;
					}}
				/>
				<DriveTimelinePanel serial="A" group="dash" {...props} />
				<DriveTimelinePanel serial="B" group="dash" {...props} />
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
