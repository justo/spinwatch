import type { TimelineStatesResponse } from '@spinwatch/shared';
import {
	UNKNOWN,
	codeOf,
	seriesFromTiles,
	type DiskTile,
	type StateSeries,
} from '../components/timeline/lib/stateSeries';
import type { TimeWindow } from '../components/timeline/lib/timeWindow';

// The tile cache for drive power history (#464; design in
// docs/2026-11-10-timeline-range-store.md). Pure: no React, no store, its fetch,
// clock and change callback injected, so every rule is tested on its own.

export interface TileQuery {
	disks: number[];
	from: number;
	to: number;
	tile: number;
}

export interface TileCacheOptions {
	tileSeconds: number;
	fetchTiles: (q: TileQuery, signal: AbortSignal) => Promise<TimelineStatesResponse>;
	onChange: (landed: { live: boolean }) => void;
	now?: () => number;
	budget?: number;
	runTiles?: number;
	maxInFlight?: number;
	maxDisks?: number;
	liveStaleMs?: number;
	retryMs?: number;
	warn?: (message: string) => void;
}

interface Held extends DiskTile {
	fetchedAt: number;
	lastUsed: number;
	// Delivered by an answer that already counted this tile settled. Only then is it
	// never fetched again: one fetched while live can still be missing late rows.
	final: boolean;
}

interface Tile {
	coverage: [number, number][];
	disks: Map<number, Held>;
}

interface Need {
	disks: Set<number>;
	range: TimeWindow;
	visible: TimeWindow;
}

interface Block {
	from: number;
	count: number;
	disks: number[];
	visible: boolean;
}

const key = (disk: number, from: number) => `${disk}:${from}`;
const lastState = (t: DiskTile): number | null => (t.s.length > 0 ? t.s[t.s.length - 1]! : t.start);

export class TileCache {
	private readonly tile: number;
	private readonly opts: Required<Omit<TileCacheOptions, 'tileSeconds' | 'fetchTiles' | 'onChange' | 'warn'>>;
	private readonly tiles = new Map<number, Tile>();
	private readonly needs = new Map<string, Need>();
	private readonly inFlight = new Set<string>();
	private readonly failedUntil = new Map<string, number>();
	private readonly retried = new Set<string>();
	private readonly accepted = new Set<string>();
	private readonly retiredEpochs = new Set<string>();
	private epoch: string | null = null;
	private settledTo = -Infinity;
	private held = 0;
	private active = 0;
	private waiters: (() => void)[] = [];
	private abort = new AbortController();
	private changes = 0;

	private readonly config: TileCacheOptions;

	constructor(config: TileCacheOptions) {
		this.config = config;
		this.tile = config.tileSeconds;
		this.opts = {
			now: config.now ?? Date.now,
			budget: config.budget ?? 2_000_000,
			runTiles: config.runTiles ?? 8,
			maxInFlight: config.maxInFlight ?? 2,
			maxDisks: config.maxDisks ?? 64,
			liveStaleMs: config.liveStaleMs ?? 15_000,
			retryMs: config.retryMs ?? 10_000,
		};
	}

	// What an owner (a page's loader, a component) needs held. Re-registering
	// replaces the owner's previous need.
	register(owner: string, disks: number[], range: TimeWindow, visible: TimeWindow = range): void {
		this.needs.set(owner, { disks: new Set(disks), range, visible });
	}

	unregister(owner: string): void {
		this.needs.delete(owner);
	}

	// Sends what is missing or stale, and resolves once nothing is outstanding.
	pump(): Promise<void> {
		this.fill();
		if (this.active === 0) return Promise.resolve();
		return new Promise(resolve => this.waiters.push(resolve));
	}

	retryFailures(): void {
		this.failedUntil.clear();
	}

	status(disks: number[], view: TimeWindow): { failed: boolean; held: boolean } {
		let failed = false;
		let held = false;
		const last = Math.min(this.tileFrom(view.end - 1), this.tileFrom(this.opts.now()));
		for (let from = this.tileFrom(view.start); from <= last; from += this.tile) {
			const tile = this.tiles.get(from);
			for (const disk of disks) {
				failed ||= this.failedUntil.has(key(disk, from));
				held ||= tile?.disks.has(disk) ?? false;
				if (failed && held) return { failed, held };
			}
		}
		return { failed, held };
	}

	isSettled(from: number): boolean {
		return from + this.tile <= this.settledTo;
	}

	// A drive's history over `range` from whatever is held. A tile not held is
	// unknown: never a neighbour's state carried across.
	series(disk: number, range: TimeWindow, absentSince?: number | null): StateSeries {
		const used = this.opts.now();
		// Nothing past the live tile is history: the server answers a future tile with
		// the carried state, and drawn, that paints bars ahead of the now-marker.
		const liveFrom = this.tileFrom(used);
		const first = Math.min(this.tileFrom(range.start), liveFrom);
		const last = Math.min(Math.max(first, this.tileFrom(range.end - 1)), liveFrom) + this.tile;
		const tiles: (DiskTile | null)[] = [];
		const coverage: [number, number][] = [];
		for (let from = first; from < last; from += this.tile) {
			const tile = this.tiles.get(from);
			const held = tile?.disks.get(disk) ?? null;
			if (held) held.lastUsed = used;
			tiles.push(held);
			if (held && tile) coverage.push(...tile.coverage);
		}
		return seriesFromTiles({
			from: first * 1000,
			tileMs: this.tile * 1000,
			tiles,
			coverage,
			open: !this.isSettled(last - this.tile),
			absentSince,
		});
	}

	// A live change from SSE, folded into the live tile it lands in. Everything at
	// or after it is superseded until the tile is next fetched.
	applyLive(disk: number, atMs: number, state: string): boolean {
		const held = this.tiles.get(this.tileFrom(atMs))?.disks.get(disk);
		if (!held || held.final) return false;
		let keep = held.t.length;
		while (keep > 0 && held.t[keep - 1]! >= atMs) keep--;
		this.held -= held.t.length - keep;
		held.t.length = keep;
		held.s.length = keep;
		const code = codeOf(state);
		if (lastState(held) !== code) {
			held.t.push(atMs);
			held.s.push(code);
			this.held++;
		}
		this.changes++;
		return true;
	}

	get changesHeld(): number {
		return this.held;
	}

	// Moves whenever anything a `series` call could read changes.
	get version(): number {
		return this.changes;
	}

	private tileFrom(ms: number): number {
		return Math.floor(ms / 1000 / this.tile) * this.tile;
	}

	private fill(): void {
		while (this.active < this.opts.maxInFlight) {
			const block = this.nextBlock();
			if (!block) break;
			this.send(block);
		}
		if (this.active === 0) {
			const waiters = this.waiters;
			this.waiters = [];
			for (const resolve of waiters) resolve();
		}
	}

	private wanted(disk: number, from: number, now: number): boolean {
		const k = key(disk, from);
		if (this.inFlight.has(k) || (this.failedUntil.get(k) ?? 0) > now) return false;
		const held = this.tiles.get(from)?.disks.get(disk);
		if (!held) return true;
		return !held.final && now - held.fetchedAt >= this.opts.liveStaleMs;
	}

	// Missing tiles grouped by the set of drives needing them, in runs of at most
	// `runTiles`, visible first and nearest now first.
	private nextBlock(): Block | null {
		const now = this.opts.now();
		const byTile = new Map<number, { disks: Set<number>; visible: boolean }>();
		for (const need of this.needs.values()) {
			const last = Math.min(this.tileFrom(need.range.end - 1), this.tileFrom(now));
			for (let from = this.tileFrom(need.range.start); from <= last; from += this.tile) {
				const visible = from * 1000 < need.visible.end && (from + this.tile) * 1000 > need.visible.start;
				for (const disk of need.disks) {
					if (!this.wanted(disk, from, now)) continue;
					const entry = byTile.get(from) ?? { disks: new Set<number>(), visible: false };
					entry.disks.add(disk);
					entry.visible ||= visible;
					byTile.set(from, entry);
				}
			}
		}
		if (byTile.size === 0) return null;
		const blocks: Block[] = [];
		const froms = [...byTile.keys()].sort((a, b) => a - b);
		for (const from of froms) {
			const entry = byTile.get(from)!;
			const disks = [...entry.disks].sort((a, b) => a - b);
			const prev = blocks[blocks.length - 1];
			const contiguous = prev && prev.from + prev.count * this.tile === from;
			if (
				contiguous &&
				prev.count < this.opts.runTiles &&
				prev.visible === entry.visible &&
				prev.disks.join() === disks.join()
			) {
				prev.count++;
			} else blocks.push({ from, count: 1, disks, visible: entry.visible });
		}
		blocks.sort((a, b) => Number(b.visible) - Number(a.visible) || b.from - a.from);
		const block = blocks[0]!;
		return { ...block, disks: block.disks.slice(0, this.opts.maxDisks) };
	}

	private send(block: Block): void {
		const keys: string[] = [];
		for (let i = 0; i < block.count; i++) {
			for (const disk of block.disks) keys.push(key(disk, block.from + i * this.tile));
		}
		for (const k of keys) this.inFlight.add(k);
		this.active++;
		const signal = this.abort.signal;
		const query = { disks: block.disks, from: block.from, to: block.from + block.count * this.tile, tile: this.tile };
		let live = false;
		this.config
			.fetchTiles(query, signal)
			.then(answer => {
				live = this.store(answer, query);
			})
			.catch(() => {
				if (!signal.aborted) this.backOff(keys);
			})
			.finally(() => {
				for (const k of keys) this.inFlight.delete(k);
				this.active--;
				this.config.onChange({ live });
				this.fill();
			});
	}

	private backOff(keys: string[]): void {
		const until = this.opts.now() + this.opts.retryMs;
		for (const k of keys) this.failedUntil.set(k, until);
	}

	// Returns whether the answer held a live tile. Staleness runs from arrival: a
	// slow answer timed from its send would already be stale, and refetch forever.
	private store(answer: TimelineStatesResponse, query: TileQuery): boolean {
		if (!isStatesResponse(answer)) throw new Error('malformed state tiles');
		const arrivedAt = this.opts.now();
		const missing = new Set<string>();
		for (let from = query.from; from < query.to; from += this.tile) {
			for (const disk of query.disks) missing.add(key(disk, from));
		}
		// From a database since replaced: hold nothing, and back off rather than ask again at once.
		if (this.retiredEpochs.has(answer.epoch)) throw new Error('retired epoch');
		if (answer.epoch !== this.epoch) {
			if (this.epoch !== null) this.reset(answer.epoch);
			this.epoch = answer.epoch;
		}
		this.settledTo = Math.max(this.settledTo, answer.settled_to);
		const codes = answer.states.map(codeOf);
		const code = (i: number) => codes[i] ?? UNKNOWN;
		let live = false;
		this.changes++;
		for (const t of answer.tiles) {
			if (t.from < query.from || t.from >= query.to || (t.from - query.from) % this.tile !== 0) continue;
			const final = t.from + this.tile <= answer.settled_to;
			if (!final) live = true;
			const tile = this.tiles.get(t.from) ?? { coverage: [], disks: new Map() };
			tile.coverage = t.coverage.map(([a, b]) => [(t.from + a) * 1000, (t.from + b) * 1000]);
			this.tiles.set(t.from, tile);
			for (const disk of query.disks) {
				const d = t.disks[String(disk)];
				if (!d) continue;
				missing.delete(key(disk, t.from));
				this.held -= tile.disks.get(disk)?.t.length ?? 0;
				tile.disks.set(disk, {
					start: d.start === null ? null : code(d.start),
					t: d.t.map(offset => (t.from + offset) * 1000),
					s: d.s.map(code),
					truncated: d.truncated,
					fetchedAt: arrivedAt,
					lastUsed: arrivedAt,
					final,
				});
				this.held += d.t.length;
				this.failedUntil.delete(key(disk, t.from));
			}
		}
		// What the answer left out is backed off, not asked for again at once.
		this.backOff([...missing]);
		for (const disk of query.disks) {
			for (let from = query.from - this.tile; from < query.to; from += this.tile) this.crossCheck(disk, from);
		}
		this.evict();
		return live;
	}

	// A settled tile's last state must be the next tile's start. A mismatch (say,
	// retention deleting a carry-in row between the two fetches) drops both once.
	private crossCheck(disk: number, leftFrom: number): void {
		const left = this.tiles.get(leftFrom)?.disks.get(disk);
		const right = this.tiles.get(leftFrom + this.tile)?.disks.get(disk);
		if (!left || !right || left.truncated || !left.final) return;
		if (lastState(left) === right.start) return;
		const pair = key(disk, leftFrom);
		if (this.accepted.has(pair)) return;
		if (this.retried.has(pair)) {
			this.accepted.add(pair);
			this.config.warn?.(`timeline tiles disagree at ${pair} after a refetch; drawing them as served`);
			return;
		}
		this.retried.add(pair);
		this.drop(disk, leftFrom);
		this.drop(disk, leftFrom + this.tile);
	}

	private drop(disk: number, from: number): void {
		const tile = this.tiles.get(from);
		const held = tile?.disks.get(disk);
		if (!tile || !held) return;
		this.changes++;
		this.held -= held.t.length;
		tile.disks.delete(disk);
		if (tile.disks.size === 0) this.tiles.delete(from);
	}

	private pinned(disk: number, from: number): boolean {
		for (const need of this.needs.values()) {
			if (need.disks.has(disk) && (from + this.tile) * 1000 > need.range.start && from * 1000 < need.range.end)
				return true;
		}
		return false;
	}

	private evict(): void {
		if (this.held <= this.opts.budget) return;
		const candidates: { disk: number; from: number; lastUsed: number }[] = [];
		for (const [from, tile] of this.tiles) {
			for (const [disk, held] of tile.disks) {
				if (!this.pinned(disk, from)) candidates.push({ disk, from, lastUsed: held.lastUsed });
			}
		}
		candidates.sort((a, b) => a.lastUsed - b.lastUsed);
		for (const c of candidates) {
			if (this.held <= this.opts.budget) break;
			this.drop(c.disk, c.from);
		}
	}

	private reset(nextEpoch: string): void {
		if (this.epoch !== null) this.retiredEpochs.add(this.epoch);
		this.epoch = nextEpoch;
		this.changes++;
		this.tiles.clear();
		this.failedUntil.clear();
		this.retried.clear();
		this.accepted.clear();
		this.held = 0;
		this.settledTo = -Infinity;
		this.abort.abort();
		this.abort = new AbortController();
	}
}

function isStatesResponse(x: unknown): x is TimelineStatesResponse {
	const r = x as TimelineStatesResponse | null;
	return (
		!!r &&
		typeof r.epoch === 'string' &&
		Array.isArray(r.tiles) &&
		Array.isArray(r.states) &&
		typeof r.settled_to === 'number'
	);
}
