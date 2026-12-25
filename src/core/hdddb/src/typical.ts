import type { DriveVariant, RawPowerState } from '@spinwatch/shared';

// Median state-to-idle ratios across hdddb for states without model-specific wattage.

export type TypicalPower = {
	idle_w: number; // median idle draw across variants
	variants: number; // variants the profile was derived from
	ratios: Partial<Record<RawPowerState, { ratio: number; n: number; family?: boolean }>>;
	idleBasis?: 'family' | 'rpm';
	familyName?: string;
};

// Fewer variants than this list a state, and no ratio is offered for it.
export const MIN_SAMPLES = 5;

const median = (xs: number[]) => {
	const s = [...xs].sort((a, b) => a - b);
	const m = s.length >> 1;
	return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export function typicalPower(variants: Partial<DriveVariant>[]): TypicalPower {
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

// Several model codes can share a single manufacturer's power table.
export function distinctPowerProfiles(variants: DriveVariant[]): DriveVariant[] {
	const unique = new Map<string, DriveVariant>();
	for (const variant of variants) {
		const watts = variant.wattage;
		if (!watts || !(watts.IDLE ?? watts.IDLE_A)) continue;
		unique.set(JSON.stringify(Object.entries(watts).sort()), variant);
	}
	return [...unique.values()];
}

export function comparablePower(global: TypicalPower, family: TypicalPower, rpm?: TypicalPower): TypicalPower {
	const idleBasis = family.variants >= MIN_SAMPLES ? 'family' : rpm && rpm.variants >= MIN_SAMPLES ? 'rpm' : undefined;
	const ratios = { ...global.ratios };
	for (const [state, ratio] of Object.entries(family.ratios) as [
		RawPowerState,
		NonNullable<TypicalPower['ratios'][RawPowerState]>,
	][]) {
		ratios[state] = { ...ratio, family: true };
	}
	return {
		...global,
		idle_w:
			idleBasis === 'family' ? family.idle_w : idleBasis === 'rpm' ? (rpm?.idle_w ?? global.idle_w) : global.idle_w,
		idleBasis,
		ratios,
	};
}
