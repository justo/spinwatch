import { describe, test, expect, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { Disk } from '../../../api';
import { useStore } from '../../../store';
import { EMPTY_SERIES } from '../lib/stateSeries';
import { useSeries } from './useSeries';

const drive = (id: number, serial: string) => ({ id, serial, device: `/dev/sd${id}`, pool: 'tank' }) as Disk;

describe('useSeries', () => {
	const watchSeries = vi.fn();
	const unwatchSeries = vi.fn();
	const readSeries = vi.fn(() => [EMPTY_SERIES]);

	beforeEach(() => {
		vi.clearAllMocks();
		useStore.setState({ watchSeries, unwatchSeries, readSeries });
	});

	test('watches its range, follows it as it moves, and lets go on unmount', () => {
		const drives = [drive(3, 'SER-A')];
		const { rerender, unmount, result } = renderHook(({ end }) => useSeries(drives, end - 100, end), {
			initialProps: { end: 1000 },
		});
		expect(result.current).toEqual([EMPTY_SERIES]);
		const owner = watchSeries.mock.calls[0]![0] as string;
		expect(watchSeries).toHaveBeenLastCalledWith(owner, [expect.objectContaining({ id: 3, key: 'SER-A' })], {
			start: 900,
			end: 1000,
		});

		rerender({ end: 2000 });
		expect(watchSeries).toHaveBeenLastCalledWith(owner, expect.any(Array), { start: 1900, end: 2000 });
		expect(unwatchSeries).not.toHaveBeenCalled();

		unmount();
		expect(unwatchSeries).toHaveBeenCalledWith(owner);
	});

	test('re-reads when tile data lands', () => {
		const drives = [drive(3, 'SER-A')];
		renderHook(() => useSeries(drives, 0, 100));
		const reads = readSeries.mock.calls.length;
		act(() => useStore.setState(s => ({ tileVersion: s.tileVersion + 1 })));
		expect(readSeries.mock.calls.length).toBeGreaterThan(reads);
	});
});
