export interface Laneable {
	startedAt: number;
	endedAt: number | null;
}

// Greedy earliest-start lane packing: each item takes the first lane whose last
// bar ended in an earlier second. Pure, so packing is tested independently of rendering.
//
// `maxLanes` caps how tall the packing may grow. Once the budget is spent, an item
// that fits nowhere drops into the lane that frees up soonest instead of opening a
// new one — a pool with 400 concurrent sessions would otherwise pack dozens of
// lanes deep and push the axis off screen. The overlap that creates is resolved
// downstream by `layoutProcessBars`, which merges pixel-adjacent bars into one
// cluster, so the lane budget costs detail, never data.
export function packLanes<T extends Laneable>(
	items: T[],
	now: number,
	maxLanes = Number.POSITIVE_INFINITY,
): { placed: { item: T; lane: number }[]; laneCount: number } {
	const ordered = [...items].sort((a, b) => a.startedAt - b.startedAt);
	const laneEnds: number[] = [];
	const placed = ordered.map(item => {
		const end = item.endedAt ?? now;
		let lane = laneEnds.findIndex(e => e < item.startedAt);
		if (lane === -1) {
			if (laneEnds.length < maxLanes) {
				lane = laneEnds.length;
				laneEnds.push(end);
			} else {
				lane = argMin(laneEnds);
				laneEnds[lane] = Math.max(laneEnds[lane], end);
			}
		} else laneEnds[lane] = end;
		return { item, lane };
	});
	return { placed, laneCount: Math.max(1, laneEnds.length) };
}

function argMin(xs: number[]): number {
	let best = 0;
	for (let i = 1; i < xs.length; i++) if (xs[i] < xs[best]) best = i;
	return best;
}
