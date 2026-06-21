export const MIN = 60_000
export const HOUR = 3_600_000
export const DAY = 86_400_000

// Zoom span clamps: don't let a wheel-zoom shrink below 5 minutes or grow past
// 90 days. Presets span 1H…30D; these give headroom on both ends.
export const MIN_SPAN = 5 * MIN
export const MAX_SPAN = 90 * DAY

export interface TimeWindow { start: number; end: number }   // epoch ms

export interface TimeScale {
  width: number
  span: number
  xOf(t: number): number
  timeAt(px: number): number
}

export function makeScale(window: TimeWindow, width: number): TimeScale {
  const span = window.end - window.start
  return {
    width,
    span,
    xOf: (t) => {
      const x = ((t - window.start) / span) * width
      return x < 0 ? 0 : x > width ? width : x
    },
    timeAt: (px) => window.start + (px / width) * span,
  }
}

// Cursor-anchored zoom. factor < 1 zooms in (span shrinks), > 1 zooms out.
// cursorT keeps its relative position in the window; the span is clamped to
// [limits.min, limits.max].
export function zoomWindow(
  window: TimeWindow,
  cursorT: number,
  factor: number,
  limits: { min: number; max: number },
): TimeWindow {
  const span = window.end - window.start
  const newSpan = Math.max(limits.min, Math.min(limits.max, span * factor))
  const f = (cursorT - window.start) / span
  const start = cursorT - f * newSpan
  return { start, end: start + newSpan }
}

// Expand a window by `factor` of its span on each side. Used to render track
// content wider than the viewport so a transform-based pan/zoom never exposes
// blank edges before the committed window re-renders.
export function overscanWindow(window: TimeWindow, factor: number): TimeWindow {
  const margin = (window.end - window.start) * factor
  return { start: window.start - margin, end: window.end + margin }
}

// Pan by a pixel delta. Dragging content right (dxPx > 0) moves the window
// earlier; span is preserved.
export function panWindow(window: TimeWindow, dxPx: number, width: number): TimeWindow {
  const span = window.end - window.start
  const dt = (dxPx / width) * span
  return { start: window.start - dt, end: window.end - dt }
}

export interface Preset { key: string; label: string; span: number }  // span 0 = fit
export const PRESETS: Preset[] = [
  { key: 'fit', label: 'FIT', span: 0 },
  { key: '30d', label: '30D', span: 30 * DAY },
  { key: '7d',  label: '7D',  span: 7 * DAY },
  { key: '24h', label: '24H', span: 24 * HOUR },
  { key: '6h',  label: '6H',  span: 6 * HOUR },
  { key: '1h',  label: '1H',  span: HOUR },
]

export function presetWindow(key: string, now: number, historyStart?: number): TimeWindow {
  if (key === 'fit') return { start: historyStart ?? now - 30 * DAY, end: now }
  const p = PRESETS.find((x) => x.key === key) ?? PRESETS[3]
  return { start: now - p.span, end: now }
}

const TICK_STEPS = [
  MIN, 2 * MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN,
  HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR,
  DAY, 2 * DAY, 7 * DAY,
]

export function chooseStep(span: number, target = 6): number {
  const ideal = span / target
  for (const s of TICK_STEPS) if (s >= ideal) return s
  return TICK_STEPS[TICK_STEPS.length - 1]
}

export interface AxisTick { t: number; major: boolean }   // labels formatted by the component

export function axisTicks(start: number, end: number, target = 6): AxisTick[] {
  const step = chooseStep(end - start, target)
  const ticks: AxisTick[] = []
  let t = Math.ceil(start / step) * step
  for (; t <= end; t += step) ticks.push({ t, major: t % DAY === 0 })
  return ticks
}
