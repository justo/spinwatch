import { useCallback, useEffect, useMemo } from 'react';
import { useStore, selectView } from '../../../store';
import { presetWindow, type TimeWindow } from '../lib/timeWindow';

// The group's shared window and every action that moves it, for one panel. Both
// panel kinds commit through here so the follow rule (#188) has one home: any pan
// or zoom clears it, a preset keeps it, and the live control toggles it.
export function useGroupWindow(group: string, activePreset: string | null, now: number) {
	const setView = useStore(s => s.setView);
	// Primitive subscriptions: hover (hoverTime) must not re-render the stack.
	const vStart = useStore(s => selectView(group)(s)?.start);
	const vEnd = useStore(s => selectView(group)(s)?.end);
	const fallbackPreset = activePreset ?? '24h';
	// `null` is a zoomed or panned span, not "unset", so `??` would relabel it 24H.
	const preset = useStore(s => {
		const v = selectView(group)(s);
		return v ? v.preset : fallbackPreset;
	});
	const follow = useStore(s => selectView(group)(s)?.follow ?? false);

	const window = useMemo<TimeWindow>(
		() => (vStart != null && vEnd != null ? { start: vStart, end: vEnd } : presetWindow(fallbackPreset, now)),
		[vStart, vEnd, fallbackPreset, now],
	);

	// Seed the shared view once so the group has a window to patch.
	const seeded = vStart != null && vEnd != null;
	useEffect(() => {
		if (!seeded) setView(group, { ...presetWindow(fallbackPreset, now), preset: fallbackPreset });
	}, [seeded, group, fallbackPreset, now, setView]);

	const span = window.end - window.start;
	const onPreset = useCallback(
		(key: string) => setView(group, { ...presetWindow(key, now), preset: key }),
		[group, now, setView],
	);
	const onJumpNow = useCallback(() => setView(group, { start: now - span, end: now }), [group, now, span, setView]);
	const onToggleFollow = useCallback(
		() => setView(group, follow ? { follow: false } : { start: now - span, end: now, follow: true }),
		[group, now, span, follow, setView],
	);
	// A pan keeps the span, so the preset still names it; only a zoom leaves it.
	const onPan = useCallback((w: TimeWindow) => setView(group, { ...w, follow: false }), [group, setView]);
	const onZoom = useCallback(
		(w: TimeWindow) => setView(group, { ...w, preset: null, follow: false }),
		[group, setView],
	);

	return { window, preset, follow, onPreset, onJumpNow, onToggleFollow, onPan, onZoom };
}

/** Whether the window's right edge is at live time, within one minute. */
export const isAtLive = (window: TimeWindow, now: number): boolean => Math.abs(window.end - now) <= 60_000;
