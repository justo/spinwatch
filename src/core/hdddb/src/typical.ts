import type { DriveVariant, RawPowerState } from '@spinwatch/shared';

// A typical drive's power levels, derived from every hdddb variant that lists
// wattage: each state's median ratio to the variant's idle draw (IDLE, else
// IDLE_A), and the median idle draw itself. It places a level a drive's own
// datasheet lacks on the DRAW track. It is never used to price energy.

export type TypicalPower = {
	idle_w: number; // median idle draw across variants
	variants: number; // variants the profile was derived from
	ratios: Partial<Record<RawPowerState, { ratio: number; n: number }>>;
};

// Fewer variants than this list a state, and no ratio is offered for it.
export const MIN_SAMPLES = 5;

const median = (xs: number[]) => {
	const s = [...xs].sort((a, b) => a - b);
	const m = s.length >> 1;
	return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export function typicalPower(variants: DriveVariant[]): TypicalPower {
	const refs: number[] = [];
	const byState = new Map<RawPowerState, number[]>();
	for (const v of variants) {
		const w = v.wattage;
		const ref = w?.IDLE ?? w?.IDLE_A;
		if (!w || !ref || ref <= 0) continue;
		refs.push(ref);
		for (const [state, watts] of Object.entries(w) as [RawPowerState, number][]) {
			if (typeof watts !== 'number') continue;
			const list = byState.get(state) ?? [];
			list.push(watts / ref);
			byState.set(state, list);
		}
	}
	const ratios: TypicalPower['ratios'] = {};
	for (const [state, xs] of byState) {
		if (xs.length >= MIN_SAMPLES) ratios[state] = { ratio: median(xs), n: xs.length };
	}
	return { idle_w: refs.length ? median(refs) : 0, variants: refs.length, ratios };
}
