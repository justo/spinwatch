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
});
