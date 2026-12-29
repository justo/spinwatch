import { comparableDrivePower, describeDrive, type TypicalPower } from '@spinwatch/hdddb';
import {
	POWER_DRAW_ORDER,
	type PowerLevel,
	type PowerStateRow,
	type RawPowerState,
	type WattEstimates,
} from '@spinwatch/shared';
import type { Wattage } from './compute';

// See the `src/power/` row in src/core/server/AGENTS.md.

const rank = (s: RawPowerState) => {
	const i = POWER_DRAW_ORDER.indexOf(s);
	return i < 0 ? POWER_DRAW_ORDER.length : i;
};

// Every state the window used gets a level; one with no datasheet figure gets a
// `guess` from the typical profile, scaled to this drive's own idle draw where a
// known level gives it, and kept in order between its known neighbours.
export function withGuesses(levels: PowerLevel[], states: PowerStateRow[], typical: TypicalPower): PowerLevel[] {
	const out = new Map(levels.map(l => [l.state, { ...l }]));
	for (const r of states) {
		if (r.seconds <= 0 || out.has(r.priced_as)) continue;
		out.set(r.priced_as, { state: r.priced_as, watts: null, used: true });
	}
	const ratio = (s: RawPowerState) => typical.ratios[s]?.ratio ?? null;
	// Even an unseen level can cap its neighbour. Only return the levels requested by the chart.
	const sorted = [...out.values()];
	for (const state of POWER_DRAW_ORDER) {
		if (!out.has(state)) sorted.push({ state, watts: null, used: false });
	}
	sorted.sort((a, b) => rank(a.state) - rank(b.state));
	const known = sorted.filter(l => l.watts !== null && ratio(l.state) !== null);
	const anchor = known.find(l => l.state === 'IDLE') ?? known.find(l => l.state === 'IDLE_A') ?? known[0];
	const idle = anchor ? (anchor.watts as number) / ratio(anchor.state)! : typical.idle_w;
	const idleBasis = anchor
		? `model’s ${anchor.state} (${anchor.watts} W)${anchor.state !== 'IDLE' ? `, giving a ${idle.toFixed(2)} W idle baseline` : ''}`
		: `${typical.idleBasis === 'family' ? 'family' : typical.idleBasis === 'rpm' ? 'same-RPM' : 'global'} median idle (${idle} W)`;
	for (const l of sorted) {
		if (l.watts !== null) continue;
		const r = ratio(l.state);
		if (r === null || idle <= 0) {
			l.guess = null;
			continue;
		}
		let g = idle * r;
		// Above: the nearest level already placed (known or guessed), so guesses keep their order too.
		const above = sorted.filter(k => (k.watts ?? k.guess) != null && rank(k.state) < rank(l.state)).at(-1);
		const below = sorted.find(k => k.watts !== null && rank(k.state) > rank(l.state));
		const hi = above ? (above.watts ?? above.guess)! : Number.POSITIVE_INFINITY;
		const lo = below?.watts ?? 0;
		// A guess that would cross a neighbour takes its wattage: published tables often
		// give adjacent states equal draw. With none above, just clear of the one below.
		const unbounded = g;
		if (!Number.isFinite(hi)) g = Math.max(g, lo * 1.1);
		else g = Math.min(Math.max(g, lo), hi);
		l.guess = g;
		const sample = typical.ratios[l.state]!;
		const cohort = sample.family ? (typical.familyName ?? 'same family') : 'global';
		l.estimate_source = sample.family ? `${cohort} median` : `Global ${l.state} median`;
		l.estimate_basis = `${cohort} ratio ${r.toFixed(3)} (${sample.n} profiles), scaled from ${idleBasis}${g !== unbounded ? ', adjusted to preserve state order' : ''}.`;
	}
	// Compare neighbours at full precision so a rounded-down estimate cannot pull the next equal level down.
	for (const level of sorted) {
		if (level.guess != null) level.guess = Math.round(level.guess * 100) / 100;
	}
	return sorted.filter(l => out.has(l.state)).sort((a, b) => (b.watts ?? b.guess ?? 0) - (a.watts ?? a.guess ?? 0));
}

export function withTypicalWattage(
	wattage: Wattage | null,
	typical: TypicalPower,
): {
	wattage: Wattage | null;
	details: Partial<Record<RawPowerState, Pick<PowerLevel, 'estimate_basis' | 'estimate_source'>>>;
} {
	const levels = POWER_DRAW_ORDER.map(state => ({ state, watts: wattage?.[state] ?? null, used: true }));
	const estimated = { ...wattage };
	const details: Partial<Record<RawPowerState, Pick<PowerLevel, 'estimate_basis' | 'estimate_source'>>> = {};
	for (const { state, guess, estimate_basis, estimate_source } of withGuesses(levels, [], typical)) {
		if (guess == null) continue;
		estimated[state] = guess;
		details[state] = { estimate_basis, estimate_source };
	}
	return { wattage: Object.keys(estimated).length > 0 ? estimated : null, details };
}

export function wattEstimates(models: (string | null)[]): WattEstimates {
	const out: WattEstimates = {};
	for (const model of models) {
		const published = describeDrive(model).variant?.wattage ?? null;
		const { wattage, details } = withTypicalWattage(published, comparableDrivePower(model));
		const states: WattEstimates[string] = {};
		for (const state of POWER_DRAW_ORDER) {
			const detail = details[state];
			const watts = wattage?.[state];
			if (detail && watts !== undefined)
				states[state] = { watts, basis: `${detail.estimate_source}: ${detail.estimate_basis}` };
		}
		out[model ?? ''] = states;
	}
	return out;
}
