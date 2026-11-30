import { describe, it, expect, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useStore } from '../../../store';
import { useGroupWindow } from './useGroupWindow';

const NOW = 1_700_000_000_000;

describe('useGroupWindow', () => {
	beforeEach(() => useStore.setState({ views: {} }));

	it('reports the seeded preset', () => {
		const { result } = renderHook(() => useGroupWindow('g', '24h', NOW));
		expect(result.current.preset).toBe('24h');
	});

	it('reports no preset once a zoom moves the window off it', () => {
		const { result } = renderHook(() => useGroupWindow('g', '24h', NOW));
		act(() => result.current.onZoom({ start: NOW - 5 * 60_000, end: NOW }));
		expect(result.current.preset).toBeNull();
	});

	it('keeps the preset through a pan, which leaves the span alone', () => {
		const { result } = renderHook(() => useGroupWindow('g', '24h', NOW));
		act(() => result.current.onPreset('6h'));
		act(() => result.current.onPan({ start: NOW - 8 * 3_600_000, end: NOW - 2 * 3_600_000 }));
		expect(result.current.preset).toBe('6h');
		expect(result.current.window).toEqual({ start: NOW - 8 * 3_600_000, end: NOW - 2 * 3_600_000 });
	});

	it('turns follow off on a pan', () => {
		const { result } = renderHook(() => useGroupWindow('g', '24h', NOW));
		act(() => result.current.onToggleFollow());
		expect(result.current.follow).toBe(true);
		act(() => result.current.onPan({ start: NOW - 25 * 3_600_000, end: NOW - 3_600_000 }));
		expect(result.current.follow).toBe(false);
	});
});
