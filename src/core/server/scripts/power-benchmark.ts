// Offline accuracy benchmark for the typical-drive power estimator (src/power/guess.ts).
//
//   bun scripts/power-benchmark.ts [--holdout group|family|maker] [--weight table|model]
//
// Hides published watts, estimates them from the remaining profiles, prints the errors.
// Catalog-wide assertions, outside the ordinary suite: bun test ./scripts/power-benchmark.check.ts

import { matchSpec, resolveVariant, type TypicalPower } from '@spinwatch/hdddb';
import { type DriveSpec, type DriveVariant, POWER_DRAW_ORDER, type RawPowerState } from '@spinwatch/shared';
import { HDDDB } from '../../hdddb/data/generated/hdddb';
import { loadSources } from '../../hdddb/scripts/lib/load';
import { countResearchCoverage } from '../../hdddb/scripts/lib/research-coverage';
import { comparablePower, distinctPowerProfiles, MIN_SAMPLES, typicalPower } from '../../hdddb/src/typical';
import type { Wattage } from '../src/power/compute';
import { withTypicalWattage } from '../src/power/guess';

export type Holdout = 'none' | 'group' | 'family' | 'maker';
export type Scenario = 'unrecognised' | 'family' | 'single' | 'pattern';
type Entry = { spec: DriveSpec; variant: DriveVariant };
export type Table = { id: number; watts: Wattage; entries: Entry[]; group: number };

const rank = (s: RawPowerState) => POWER_DRAW_ORDER.indexOf(s);
const statesOf = (w: Wattage) => Object.keys(w) as RawPowerState[];
const median = (xs: number[]) => {
	const s = [...xs].sort((a, b) => a - b);
	const m = s.length >> 1;
	return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

// profileOf in src/power/load.ts prices IDLE from IDLE_A before estimating.
export const withIdle = (w: Wattage): Wattage =>
	w.IDLE === undefined && w.IDLE_A !== undefined ? { ...w, IDLE: w.IDLE_A } : w;

// Rebrands stay with the company that made the drive.
export const makerOf = (family: string): string => {
	if (/^(Seagate|SAMSUNG|Maxtor)/i.test(family)) return 'seagate';
	if (/^(Western Digital|HGST|Hitachi)/i.test(family)) return 'wd';
	if (/^(Toshiba|Synology)/i.test(family)) return 'toshiba';
	return family;
};

// Rebadged and partly transcribed tables repeat a measurement without being identical, so
// agreeing on every shared state, with two distinct figures among them, counts as the same one.
export function sameMeasurement(a: Wattage, b: Wattage): boolean {
	const [x, y] = [withIdle(a), withIdle(b)];
	const shared = statesOf(x).filter(s => y[s] !== undefined);
	return shared.every(s => x[s] === y[s]) && new Set(shared.map(s => x[s])).size >= 2;
}

export function publishedTables(specs: DriveSpec[] = HDDDB): Table[] {
	const byWatts = new Map<string, Table>();
	for (const spec of specs) {
		for (const variant of spec.variants ?? []) {
			const watts = variant.wattage;
			if (!watts || statesOf(watts).length === 0) continue;
			const key = JSON.stringify(Object.entries(watts).sort());
			const table = byWatts.get(key) ?? { id: byWatts.size, watts, entries: [], group: byWatts.size };
			table.entries.push({ spec, variant });
			byWatts.set(key, table);
		}
	}
	const tables = [...byWatts.values()];
	for (const a of tables) {
		for (const b of tables) {
			if (b.id >= a.id || a.group === b.group || !sameMeasurement(a.watts, b.watts)) continue;
			const [from, to] = [a.group, b.group];
			for (const t of tables) if (t.group === from) t.group = to;
		}
	}
	return tables;
}

// Researched model codes per variant, as the app matches them. A variant only an earlier
// match shadows has none; aliases and part-number tails of one code count once.
export function modelsPerVariant(): Map<DriveVariant, number> {
	const { upstream, overlays, matches } = loadSources();
	const counts = new Map<DriveVariant, number>();
	for (const { example } of countResearchCoverage(upstream, overlays, matches).models) {
		const variant = resolveVariant(example, matchSpec(example));
		if (variant) counts.set(variant, (counts.get(variant) ?? 0) + 1);
	}
	return counts;
}

export class Cohorts {
	private readonly entries: Entry[];
	private readonly groups = new Map<DriveVariant, number>();
	private readonly cache = new Map<string, Cohort>();

	constructor(tables: Table[], specs: DriveSpec[] = HDDDB) {
		this.entries = specs.flatMap(spec => (spec.variants ?? []).map(variant => ({ spec, variant })));
		for (const t of tables) for (const e of t.entries) this.groups.set(e.variant, t.group);
	}

	training(table: Table, family: string, holdout: Holdout): Entry[] {
		if (holdout === 'none') return this.entries;
		return this.entries.filter(
			e =>
				this.groups.get(e.variant) !== table.group &&
				!(holdout === 'family' && e.spec.name === family) &&
				!(holdout === 'maker' && makerOf(e.spec.name) === makerOf(family)),
		);
	}

	for(table: Table, { spec, variant }: Entry, holdout: Holdout): Cohort {
		const key = JSON.stringify([holdout, holdout === 'none' ? null : table.group, spec.name, variant.rpm]);
		let cohort = this.cache.get(key);
		if (!cohort) {
			cohort = new Cohort(this.training(table, spec.name, holdout), spec.name, variant.rpm);
			this.cache.set(key, cohort);
		}
		return cohort;
	}
}

// comparableDrivePower in @spinwatch/hdddb, computed over a subset of the database.
export class Cohort {
	readonly global: TypicalPower;
	readonly comparable: TypicalPower;
	private readonly variants: DriveVariant[];
	private readonly own: TypicalPower;
	private readonly sameRpm: TypicalPower | undefined;
	private readonly pairs = new Map<string, number | null>();
	private lazyDistinct?: { watts: Wattage[]; global: TypicalPower; comparable: TypicalPower };
	private lazyRpm?: TypicalPower;

	constructor(training: Entry[], family: string, rpm: number | undefined) {
		this.variants = training.map(e => e.variant);
		this.global = typicalPower(this.variants);
		const inFamily = training.filter(e => e.spec.name === family).map(e => e.variant);
		this.own = typicalPower(distinctPowerProfiles(inFamily));
		const atRpm = this.variants.filter(v => v.rpm === rpm);
		this.sameRpm = rpm === undefined ? undefined : typicalPower(distinctPowerProfiles(atRpm));
		this.comparable = comparablePower(this.global, this.own, this.sameRpm);
	}

	get distinct() {
		if (!this.lazyDistinct) {
			const variants = distinctPowerProfiles(this.variants);
			const global = typicalPower(variants);
			const comparable = comparablePower(global, this.own, this.sameRpm);
			this.lazyDistinct = { watts: variants.map(v => withIdle(v.wattage!)), global, comparable };
		}
		return this.lazyDistinct;
	}

	get comparableRpm(): TypicalPower {
		const ratios = { ...this.global.ratios, ...this.sameRpm?.ratios };
		this.lazyRpm ??= comparablePower({ ...this.global, ratios }, this.own, this.sameRpm);
		return this.lazyRpm;
	}

	private medianOver(key: string, needs: RawPowerState[], of: (w: Wattage) => number): number | null {
		let value = this.pairs.get(key);
		if (value === undefined) {
			const xs = this.distinct.watts.filter(w => needs.every(s => w[s] !== undefined)).map(of);
			value = xs.length >= MIN_SAMPLES ? median(xs) : null;
			this.pairs.set(key, value);
		}
		return value;
	}

	ratioBetween(state: RawPowerState, from: RawPowerState): number | null {
		return this.medianOver(`${state}/${from}`, [state, from], w => w[state]! / w[from]!);
	}

	idleBPosition(): number | null {
		return this.medianOver(
			'IDLE_B position',
			['IDLE', 'IDLE_B', 'IDLE_C'],
			w => (w.IDLE_B! - w.IDLE_C!) / (w.IDLE! - w.IDLE_C!),
		);
	}
}

type Rules = {
	bound: 'midpoint' | 'upper' | 'clamp'; // what a guess that crosses a neighbour becomes
	ratios?: 'distinct' | 'rpm'; // cohort weighting other than the shipped one
	stopped?: boolean; // STANDBY, STANDBY_Z and SLEEP copy whichever of them is known
	reducedY?: boolean; // STANDBY_Y copies IDLE_C where both are mapped as reduced speed
	idleB?: boolean; // place IDLE_B between known IDLE and IDLE_C
	nearest?: boolean; // scale from the nearest known state instead of idle
};

// 'midpoint' is the estimator as of #745.
export const ALTERNATIVES = {
	midpoint: { bound: 'midpoint' },
	upperOnly: { bound: 'upper' },
	idleB: { bound: 'clamp', idleB: true },
	nearest: { bound: 'clamp', nearest: true },
	stopped: { bound: 'clamp', stopped: true },
	reducedY: { bound: 'clamp', reducedY: true },
	distinct: { bound: 'clamp', ratios: 'distinct' },
	rpm: { bound: 'clamp', ratios: 'rpm' },
} satisfies Record<string, Rules>;

const STOPPED: RawPowerState[] = ['STANDBY', 'STANDBY_Z', 'SLEEP'];

export function estimateWith(rules: Rules, known: Wattage, cohort: Cohort, spec: DriveSpec | null): Wattage {
	const source = rules.ratios === 'distinct' ? cohort.distinct : cohort;
	const typical = !spec ? source.global : rules.ratios === 'rpm' ? cohort.comparableRpm : source.comparable;
	const ratio = (s: RawPowerState) => typical.ratios[s]?.ratio ?? null;
	const usable = POWER_DRAW_ORDER.filter(s => known[s] !== undefined && ratio(s) !== null);
	const anchor = usable[0] === 'ACTIVE' ? (usable.find(s => s === 'IDLE' || s === 'IDLE_A') ?? 'ACTIVE') : usable[0];
	const idle = anchor ? known[anchor]! / ratio(anchor)! : typical.idle_w;
	const reduced = (s: RawPowerState) => spec?.states?.[s]?.tier === 'low_power';
	const out: Wattage = { ...known };

	const unbounded = (s: RawPowerState): number => {
		const peer = STOPPED.find(k => known[k] !== undefined);
		if (rules.stopped && STOPPED.includes(s) && peer) return known[peer]!;
		if (rules.reducedY && s === 'STANDBY_Y' && reduced('IDLE_C') && reduced(s) && out.IDLE_C) return out.IDLE_C;
		if (rules.idleB && s === 'IDLE_B' && known.IDLE && known.IDLE_C) {
			const position = cohort.idleBPosition();
			if (position !== null) return known.IDLE_C + position * (known.IDLE - known.IDLE_C);
		}
		if (rules.nearest) {
			const near = [...usable].sort((a, b) => Math.abs(rank(a) - rank(s)) - Math.abs(rank(b) - rank(s)));
			for (const from of near) {
				const r = cohort.ratioBetween(s, from);
				if (r !== null) return known[from]! * r;
			}
		}
		return idle * ratio(s)!;
	};

	for (const s of POWER_DRAW_ORDER) {
		if (known[s] !== undefined || ratio(s) === null || idle <= 0) continue;
		const above = POWER_DRAW_ORDER.filter(k => rank(k) < rank(s) && out[k] !== undefined).at(-1);
		const below = POWER_DRAW_ORDER.find(k => rank(k) > rank(s) && known[k] !== undefined);
		const lo = below ? known[below]! : 0;
		const g = unbounded(s);
		if (!above) out[s] = Math.max(g, lo * 1.1);
		else {
			const hi = out[above]!;
			const mid = (hi + lo) / 2;
			if (rules.bound === 'clamp') out[s] = Math.min(Math.max(g, lo), hi);
			else if (g > hi) out[s] = rules.bound === 'midpoint' ? mid : hi;
			else if (g < lo) out[s] = mid;
			else out[s] = g;
		}
	}
	for (const s of statesOf(out)) if (known[s] === undefined) out[s] = Math.round(out[s]! * 100) / 100;
	return out;
}

export type Method = 'shipping' | keyof typeof ALTERNATIVES;
export const METHODS = ['shipping', ...Object.keys(ALTERNATIVES)] as Method[];

export type Cell = {
	scenario: Scenario;
	state: RawPowerState;
	family: string;
	table: number;
	known: Wattage;
	actual: number;
	weight: number;
	estimates: Partial<Record<Method, number>>; // absent: the method gives no figure
};

const signature = (w: Wattage) => statesOf(w).sort().join();

// unrecognised: no database entry. family: entry without watts. single: one state missing.
// pattern: the sets of states other published tables really stop at, weighted by how many do.
// Each distinct table weighs 1, or with `models` as many as the models that resolve to it.
export function runBenchmark(
	holdout: Holdout,
	methods: Method[] = METHODS,
	{ specs = HDDDB, models }: { specs?: DriveSpec[]; models?: Map<DriveVariant, number> } = {},
): Cell[] {
	const tables = publishedTables(specs);
	const cohorts = new Cohorts(tables, specs);
	const cells: Cell[] = [];
	const patterns = Map.groupBy(tables, t => signature(t.watts));
	const covers = (t: Table, p: string) => p !== signature(t.watts) && p.split(',').every(s => s in t.watts);
	const modelsIn = (entries: Entry[]) => entries.reduce((n, e) => n + (models?.get(e.variant) ?? 0), 0);
	const size = (ts: Table[]) => (models ? ts.reduce((n, t) => n + modelsIn(t.entries), 0) : ts.length);
	const targets = new Map([...patterns.keys()].map(p => [p, size(tables.filter(t => covers(t, p)))]));

	for (const table of tables) {
		const contexts = [...Map.groupBy(table.entries, e => `${e.spec.name}|${e.variant.rpm}`).values()];
		for (const context of contexts) {
			const entry = context.at(-1)!;
			const share = models ? modelsIn(context) : 1 / contexts.length;
			if (share === 0) continue;
			const cohort = cohorts.for(table, entry, holdout);
			const measure = (scenario: Scenario, kept: RawPowerState[], w: number) => {
				const known = withIdle(Object.fromEntries(kept.map(s => [s, table.watts[s]!])) as Wattage);
				const spec = scenario === 'unrecognised' ? null : entry.spec;
				const results = methods.map(m => [
					m,
					m === 'shipping'
						? (withTypicalWattage(kept.length ? known : null, spec ? cohort.comparable : cohort.global).wattage ?? {})
						: estimateWith(ALTERNATIVES[m], known, cohort, spec),
				]) as [Method, Wattage][];
				for (const state of statesOf(table.watts)) {
					if (known[state] !== undefined) continue;
					const estimates: Cell['estimates'] = {};
					for (const [m, r] of results) if (r[state] !== undefined) estimates[m] = r[state];
					cells.push({
						scenario,
						state,
						family: entry.spec.name,
						table: table.id,
						known,
						actual: table.watts[state]!,
						weight: w * share,
						estimates,
					});
				}
			};
			const own = statesOf(table.watts);
			measure('unrecognised', [], 1);
			measure('family', [], 1);
			for (const s of own)
				if (own.length > 1)
					measure(
						'single',
						own.filter(k => k !== s),
						1,
					);
			for (const [p, like] of patterns) {
				if (covers(table, p)) measure('pattern', p.split(',') as RawPowerState[], size(like) / targets.get(p)!);
			}
		}
	}
	return cells;
}

export function accuracy(cells: Cell[], method: Method) {
	const scored = cells.flatMap(c => {
		const e = c.estimates[method];
		return e === undefined ? [] : [{ w: c.weight, d: e - c.actual }];
	});
	const total = cells.reduce((s, c) => s + c.weight, 0);
	const covered = scored.reduce((s, x) => s + x.w, 0);
	return {
		coverage: covered / total,
		mae: scored.reduce((s, x) => s + x.w * Math.abs(x.d), 0) / covered,
		bias: scored.reduce((s, x) => s + x.w * x.d, 0) / covered,
	};
}

// Change in mean absolute error, negative when `to` is better. Families are resampled whole:
// tables in one family are not independent evidence.
export function compare(cells: Cell[], from: Method, to: Method, samples = 2000) {
	const families = new Map<string, { sum: number; weight: number }>();
	let better = 0;
	let worse = 0;
	let worst: { delta: number; cell: Cell } | null = null;
	for (const cell of cells) {
		const [a, b] = [cell.estimates[from], cell.estimates[to]];
		if (a === undefined || b === undefined) continue;
		const delta = Math.abs(b - cell.actual) - Math.abs(a - cell.actual);
		if (delta < -0.05) better++;
		if (delta > 0.05) worse++;
		if (delta > (worst?.delta ?? 0)) worst = { delta, cell };
		const f = families.get(cell.family) ?? { sum: 0, weight: 0 };
		f.sum += delta * cell.weight;
		f.weight += cell.weight;
		families.set(cell.family, f);
	}
	const list = [...families.values()];
	const mean = (xs: typeof list) => xs.reduce((s, x) => s + x.sum, 0) / xs.reduce((s, x) => s + x.weight, 0);
	let seed = 746;
	const random = () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
	};
	const draws = Array.from({ length: samples }, () => mean(list.map(() => list[Math.floor(random() * list.length)]!)));
	draws.sort((x, y) => x - y);
	const at = (q: number) => draws[Math.min(samples - 1, Math.floor(q * samples))]!;
	return { delta: mean(list), low: at(0.025), high: at(0.975), better, worse, worst };
}

function print(holdout: Holdout, weight: 'table' | 'model') {
	const tables = publishedTables();
	const models = weight === 'model' ? modelsPerVariant() : undefined;
	const cells = runBenchmark(holdout, METHODS, { models });
	const n = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : '–');
	console.log(`# Power estimator benchmark: ${holdout} held out, weighted by ${weight}\n`);
	console.log(`${tables.length} distinct tables in ${new Set(tables.map(t => t.group)).size} measurement groups.`);
	if (models) {
		const priced = tables.flatMap(t => t.entries).reduce((n, e) => n + (models.get(e.variant) ?? 0), 0);
		console.log(`${priced} researched models with watts, each counted once in the family it resolves to.`);
	}
	for (const scenario of ['unrecognised', 'family', 'single', 'pattern'] as const) {
		const inScenario = cells.filter(c => c.scenario === scenario);
		console.log(`\n## ${scenario}: mean absolute error (W)\n`);
		console.log(`| State | Tables | Coverage | Bias | ${METHODS.join(' | ')} |`);
		console.log(`| --- |${' ---: |'.repeat(3 + METHODS.length)}`);
		for (const state of [...POWER_DRAW_ORDER, null]) {
			const sub = inScenario.filter(c => state === null || c.state === state);
			if (sub.length === 0) continue;
			const own = accuracy(sub, 'shipping');
			const errors = METHODS.map(m => n(accuracy(sub, m).mae)).join(' | ');
			const count = new Set(sub.map(c => c.table)).size;
			const covered = `${(own.coverage * 100).toFixed(0)}%`;
			console.log(`| ${state ?? 'All'} | ${count} | ${covered} | ${n(own.bias)} | ${errors} |`);
		}
		console.log('\n| Change | Δ MAE | 95% CI | Better | Worse | Worst |\n| --- | ---: | --- | ---: | ---: | --- |');
		for (const [from, to] of [
			['midpoint', 'shipping'],
			...METHODS.filter(m => m !== 'shipping' && m !== 'midpoint').map(m => ['shipping', m]),
		] as [Method, Method][]) {
			const c = compare(inScenario, from, to);
			const w = c.worst && `+${n(c.worst.delta)} ${c.worst.cell.family} ${c.worst.cell.state}`;
			console.log(
				`| ${from} → ${to} | ${n(c.delta)} | ${n(c.low)} to ${n(c.high)} | ${c.better} | ${c.worse} | ${w ?? '–'} |`,
			);
		}
	}
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const option = <T extends string>(name: string, allowed: readonly T[]): T => {
		const i = args.indexOf(name);
		if (i < 0) return allowed[0]!;
		const [, value] = args.splice(i, 2);
		if (!allowed.includes(value as T)) throw new Error(`${name} takes ${allowed.join(', ')}`);
		return value as T;
	};
	const holdout = option('--holdout', ['group', 'family', 'maker'] as const);
	const weight = option('--weight', ['table', 'model'] as const);
	if (args.length > 0) throw new Error(`Unknown argument ${args[0]}`);
	print(holdout, weight);
}
