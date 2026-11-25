// Bin edges for a power window: fixed steps, or local midnights in an IANA zone so
// a Month or All time view bins by the viewer's calendar day.

export const MAX_BINS = 2000;

export function stepEdges(from: number, to: number, step: number): number[] {
	const out = [from];
	for (let t = Math.floor(from / step) * step + step; t < to; t += step) out.push(t);
	out.push(to);
	return out;
}

export function isTimeZone(tz: string): boolean {
	try {
		new Intl.DateTimeFormat('en-US', { timeZone: tz });
		return true;
	} catch {
		return false;
	}
}

function offsetSeconds(t: number, fmt: Intl.DateTimeFormat): number {
	const parts = Object.fromEntries(fmt.formatToParts(new Date(t * 1000)).map(p => [p.type, p.value]));
	const asUtc = Date.UTC(
		+parts.year!,
		+parts.month! - 1,
		+parts.day!,
		+parts.hour! % 24,
		+parts.minute!,
		+parts.second!,
	);
	return asUtc / 1000 - t;
}

function localMidnight(t: number, fmt: Intl.DateTimeFormat): number {
	const local = t + offsetSeconds(t, fmt);
	const day = Math.floor(local / 86_400) * 86_400;
	let guess = day - offsetSeconds(t, fmt);
	guess = day - offsetSeconds(guess, fmt);
	return guess;
}

export function dayEdges(from: number, to: number, tz: string): number[] {
	const fmt = new Intl.DateTimeFormat('en-US', {
		timeZone: tz,
		hourCycle: 'h23',
		year: 'numeric',
		month: 'numeric',
		day: 'numeric',
		hour: 'numeric',
		minute: 'numeric',
		second: 'numeric',
	});
	const out = [from];
	// 26h clears a DST day; the next midnight is then found from inside it.
	let m = localMidnight(from, fmt);
	for (let days = 0; days < 100 * 366; days++) {
		const next = localMidnight(m + 26 * 3600, fmt);
		if (!Number.isFinite(next) || next <= m || next >= to) break;
		m = next;
		if (m > out[out.length - 1]!) out.push(m);
	}
	out.push(to);
	return out;
}

// Every seventh local midnight; past `maxBins` weeks the stride widens to stay under it.
export function weekEdges(from: number, to: number, tz: string, maxBins = 200): number[] {
	return weeklyEdges(dayEdges(from, to, tz), maxBins);
}

function weeklyEdges(days: number[], maxBins: number): number[] {
	const stride = 7 * Math.max(1, Math.ceil((days.length - 1) / 7 / maxBins));
	const out = days.filter((_, i) => i % stride === 0 && i < days.length - 1);
	out.push(days.at(-1)!);
	return out;
}

// Local days, or weeks once a range holds more than MAX_BINS days.
export function dayOrWeekEdges(from: number, to: number, tz: string): number[] {
	const days = dayEdges(from, to, tz);
	return days.length - 1 > MAX_BINS ? weeklyEdges(days, MAX_BINS) : days;
}
