import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { Disk } from '../../../api';
import { useStore, selectView } from '../../../store';
import { HOUR } from '../lib/timeWindow';
import { useTimelineData } from './useTimelineData';

const NOW = 1_000 * HOUR;
const drives = [{ id: 1, device: '/dev/sda', serial: 'SER-1', pool: 'tank', present: true }] as Disk[];

describe('useTimelineData · follow (#188)', () => {
	const load = vi.fn(async () => {});

	beforeEach(() => {
		vi.useFakeTimers({ now: NOW });
		localStorage.clear();
		load.mockClear();
		useStore.setState({
			loadTimelineWindow: load,
			dataAsOf: NOW,
			views: { g: { start: NOW - 6 * HOUR, end: NOW, preset: '6h', hoverTime: null, hoverOrigin: null, follow: true } },
		});
	});
	afterEach(() => vi.useRealTimers());

	it('slides the window with dataAsOf, keeping its span', () => {
		renderHook(() => useTimelineData(drives, 'g'));
		act(() => useStore.setState({ dataAsOf: NOW + 30_000 }));
		const v = selectView('g')(useStore.getState())!;
		expect(v.end).toBe(NOW + 30_000);
		expect(v.end - v.start).toBe(6 * HOUR);
	});

	it('does not refetch because the window slid', () => {
		renderHook(() => useTimelineData(drives, 'g'));
		act(() => vi.advanceTimersByTime(200));
		const loads = load.mock.calls.length;
		// A load landing moves dataAsOf, which slides the view. Were the fetch keyed
		// off the view, that would schedule another load, forever.
		act(() => useStore.setState({ dataAsOf: NOW + 5_000 }));
		act(() => vi.advanceTimersByTime(200));
		expect(load.mock.calls.length).toBe(loads);
	});

	it('leaves the window alone when not following', () => {
		useStore.getState().setView('g', { follow: false });
		renderHook(() => useTimelineData(drives, 'g'));
		act(() => useStore.setState({ dataAsOf: NOW + 30_000 }));
		expect(selectView('g')(useStore.getState())!.end).toBe(NOW);
	});
});
