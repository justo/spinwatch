import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { getConfig } from '../../db/index';
import { listActiveDisks } from '../../db/queries/disks';
import { dayEdges, dayOrWeekEdges, isTimeZone, MAX_BINS, stepEdges, weekEdges } from '../../power/edges';
import { driveIo } from '../../ioRollup/load';
import { drivePower, firstReading, fleetPower } from '../../power/load';
import { diskAbsenceCutoff } from '../../presence';

const DAY = 86_400;
const MAX_UNIX_SECOND = 8_640_000_000_000 - 2 * DAY;
const isUnixSecond = (t: number) => Number.isSafeInteger(t) && t >= 0 && t <= MAX_UNIX_SECOND;

type Window = { from: number; to: number } | { error: string };

// `from=all` starts at the drive's first reading, or the fleet's.
function parseWindow(q: (k: string) => string | undefined, first: () => number | null, now: number): Window {
	const toRaw = q('to');
	const to = toRaw === undefined ? now : Number(toRaw);
	if (!isUnixSecond(to)) return { error: 'to must be unix seconds' };
	const fromRaw = q('from');
	const from =
		fromRaw === 'all' ? Math.min(first() ?? to - DAY, to - 1) : fromRaw === undefined ? to - DAY : Number(fromRaw);
	if (!isUnixSecond(from)) return { error: "from must be unix seconds or 'all'" };
	if (from >= to) return { error: 'from must be before to' };
	return { from, to };
}

export function powerRoutes(db: Database) {
	const app = new Hono();

	app.get('/disks/:id/power', c => {
		const id = Number(c.req.param('id'));
		if (!Number.isInteger(id)) return c.json({ error: 'id must be an integer' }, 400);
		const now = Math.floor(Date.now() / 1000);
		const w = parseWindow(
			k => c.req.query(k),
			() => firstReading(db, id),
			now,
		);
		if ('error' in w) return c.json({ error: w.error }, 400);
		const bin = c.req.query('bin') ?? '300';
		let edges: number[];
		if (bin === 'day') {
			const tz = c.req.query('tz') ?? 'UTC';
			if (!isTimeZone(tz)) return c.json({ error: 'tz must be an IANA time zone' }, 400);
			edges = dayOrWeekEdges(w.from, w.to, tz);
		} else {
			const step = Number(bin);
			if (!Number.isInteger(step) || step < 60) return c.json({ error: "bin must be seconds (≥60) or 'day'" }, 400);
			if ((w.to - w.from) / step > MAX_BINS) return c.json({ error: `bin gives more than ${MAX_BINS} bins` }, 400);
			edges = stepEdges(w.from, w.to, step);
		}
		if (edges.length - 1 > MAX_BINS) return c.json({ error: `more than ${MAX_BINS} bins` }, 400);
		const result = drivePower(db, id, { ...w, edges, estimate: c.req.query('estimate') === '1' }, now);
		return result ? c.json(result) : c.json({ error: 'not found' }, 404);
	});

	app.get('/disks/:id/io', c => {
		const id = Number(c.req.param('id'));
		if (!Number.isInteger(id)) return c.json({ error: 'id must be an integer' }, 400);
		const now = Math.floor(Date.now() / 1000);
		const w = parseWindow(
			k => c.req.query(k),
			() => firstReading(db, id),
			now,
		);
		if ('error' in w) return c.json({ error: w.error }, 400);
		const bin = c.req.query('bin') ?? '3600';
		const tz = c.req.query('tz') ?? 'UTC';
		if ((bin === 'day' || bin === 'week') && !isTimeZone(tz)) {
			return c.json({ error: 'tz must be an IANA time zone' }, 400);
		}
		let edges: number[];
		if (bin === 'day') edges = dayOrWeekEdges(w.from, w.to, tz);
		else if (bin === 'week') edges = weekEdges(w.from, w.to, tz);
		else if (bin === '3600') {
			if ((w.to - w.from) / 3600 > MAX_BINS) return c.json({ error: `bin gives more than ${MAX_BINS} bins` }, 400);
			edges = stepEdges(w.from, w.to, 3600);
		} else return c.json({ error: "bin must be '3600', 'day' or 'week'" }, 400);
		if (edges.length - 1 > MAX_BINS) return c.json({ error: `more than ${MAX_BINS} bins` }, 400);
		const result = driveIo(db, id, edges);
		return result ? c.json(result) : c.json({ error: 'not found' }, 404);
	});

	app.get('/power', c => {
		const now = Math.floor(Date.now() / 1000);
		const w = parseWindow(
			k => c.req.query(k),
			() => firstReading(db),
			now,
		);
		if ('error' in w) return c.json({ error: w.error }, 400);
		const ids = (listActiveDisks(db, diskAbsenceCutoff(getConfig(db), now)) as { id: number }[]).map(d => d.id);
		return c.json(fleetPower(db, ids, { ...w, estimate: c.req.query('estimate') === '1' }, now));
	});

	return app;
}
