export interface Laneable { startedAt: number; endedAt: number | null }

// Greedy earliest-start lane packing: each item takes the first lane whose last
// bar has already ended. Pure, so packing is tested independently of rendering.
export function packLanes<T extends Laneable>(
  items: T[],
  now: number,
): { placed: { item: T; lane: number }[]; laneCount: number } {
  const ordered = [...items].sort((a, b) => a.startedAt - b.startedAt)
  const laneEnds: number[] = []
  const placed = ordered.map((item) => {
    const end = item.endedAt ?? now
    let lane = laneEnds.findIndex((e) => e <= item.startedAt)
    if (lane === -1) { lane = laneEnds.length; laneEnds.push(end) }
    else laneEnds[lane] = end
    return { item, lane }
  })
  return { placed, laneCount: Math.max(1, laneEnds.length) }
}
