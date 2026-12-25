// Cron evaluation for TrueNAS task schedules (#236). Middleware validates them
// with croniter, so this follows croniter's reading: dow 0 and 7 are Sunday, and
// a restricted dom with a restricted dow matches either (day_or).

export type CronSchedule = {
	minute: string;
	hour: string;
	dom: string;
	month: string;
	dow: string;
	begin?: string;
	end?: string;
};

type Field = { values: Set<number>; star: boolean };

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function parseValue(token: string, names: string[] | null, nameBase: number): number {
	const lower = token.toLowerCase();
	if (names) {
		const i = names.indexOf(lower.slice(0, 3));
		if (i >= 0 && /^[a-z]+$/.test(lower)) return i + nameBase;
	}
	if (!/^\d+$/.test(token)) throw new Error(`bad cron value ${token}`);
	return parseInt(token, 10);
}

function parseField(expr: string, min: number, max: number, names: string[] | null = null, nameBase = 0): Field {
	const values = new Set<number>();
	const trimmed = (expr ?? '*').trim() || '*';
	for (const part of trimmed.split(',')) {
		const [range, stepText] = part.split('/');
		const step = stepText === undefined ? 1 : parseInt(stepText, 10);
		if (!Number.isFinite(step) || step < 1) throw new Error(`bad cron step ${part}`);
		let lo: number;
		let hi: number;
		if (range === '*') {
			lo = min;
			hi = max;
		} else if (range!.includes('-')) {
			const [a, b] = range!.split('-');
			lo = parseValue(a!, names, nameBase);
			hi = parseValue(b!, names, nameBase);
		} else {
			lo = parseValue(range!, names, nameBase);
			hi = stepText === undefined ? lo : max;
		}
		if (lo < min || hi > max || lo > hi) throw new Error(`cron value out of range ${part}`);
		for (let v = lo; v <= hi; v += step) values.add(v);
	}
	return { values, star: trimmed === '*' };
}

export type CompiledCron = {
	minute: Field;
	hour: Field;
	dom: Field;
	month: Field;
	dow: Field;
	beginMinute: number;
	endMinute: number;
};

function minuteOfDay(hhmm: string | undefined, fallback: number): number {
	const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm ?? '');
	return m ? parseInt(m[1]!, 10) * 60 + parseInt(m[2]!, 10) : fallback;
}

// Null for a schedule this cannot read, which then matches nothing: a guessed
// reading would name the wrong task as the cause.
export function compileCron(s: CronSchedule): CompiledCron | null {
	try {
		const dow = parseField(s.dow, 0, 7, DAYS, 0);
		if (dow.values.has(7)) dow.values.add(0);
		return {
			minute: parseField(s.minute, 0, 59),
			hour: parseField(s.hour, 0, 23),
			dom: parseField(s.dom, 1, 31),
			month: parseField(s.month, 1, 12, MONTHS, 1),
			dow,
			beginMinute: minuteOfDay(s.begin, 0),
			endMinute: minuteOfDay(s.end, 23 * 60 + 59),
		};
	} catch {
		return null;
	}
}

export type LocalTime = { minute: number; hour: number; dom: number; month: number; dow: number };

const formatters = new Map<string, Intl.DateTimeFormat | null>();

function formatterFor(timezone: string): Intl.DateTimeFormat | null {
	if (!formatters.has(timezone)) {
		try {
			formatters.set(
				timezone,
				new Intl.DateTimeFormat('en-US', {
					timeZone: timezone,
					hourCycle: 'h23',
					month: 'numeric',
					day: 'numeric',
					hour: 'numeric',
					minute: 'numeric',
					weekday: 'short',
				}),
			);
		} catch {
			formatters.set(timezone, null);
		}
	}
	return formatters.get(timezone) ?? null;
}

// Null for a timezone the runtime does not know: firing times in the wrong zone
// would be off by hours and look plausible, so no answer is the safer one.
export function localTime(epochSeconds: number, timezone: string): LocalTime | null {
	const fmt = formatterFor(timezone);
	if (!fmt) return null;
	const parts: Record<string, string> = {};
	for (const p of fmt.formatToParts(new Date(epochSeconds * 1000))) parts[p.type] = p.value;
	return {
		minute: parseInt(parts.minute!, 10),
		hour: parseInt(parts.hour!, 10) % 24,
		dom: parseInt(parts.day!, 10),
		month: parseInt(parts.month!, 10),
		dow: DAYS.indexOf((parts.weekday ?? '').slice(0, 3).toLowerCase()),
	};
}

export function cronMatches(c: CompiledCron, t: LocalTime): boolean {
	if (!c.minute.values.has(t.minute) || !c.hour.values.has(t.hour) || !c.month.values.has(t.month)) return false;
	const ofDay = t.hour * 60 + t.minute;
	if (ofDay < c.beginMinute || ofDay > c.endMinute) return false;
	const domHit = c.dom.values.has(t.dom);
	const dowHit = c.dow.values.has(t.dow);
	if (c.dom.star && c.dow.star) return true;
	if (c.dom.star) return dowHit;
	if (c.dow.star) return domHit;
	return domHit || dowHit;
}

// The latest minute in (at - lagSeconds, at] the schedule fired on, in epoch
// seconds, or null.
export function firedBefore(
	c: CompiledCron,
	timezone: string,
	at: number,
	lagSeconds: number,
	localAt: typeof localTime = localTime,
): number | null {
	for (let m = Math.floor(at / 60) * 60; m > at - lagSeconds; m -= 60) {
		const local = localAt(m, timezone);
		if (!local) return null;
		if (cronMatches(c, local)) return m;
	}
	return null;
}

const DAY_NAMES = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const isNum = (v: string) => /^\d+$/.test(v.trim());
const pad = (v: string) => v.trim().padStart(2, '0');

// A phrase for the common shapes, and the raw fields for everything else.
export function describeCron(s: CronSchedule): string {
	const c = compileCron(s);
	const raw = `cron ${s.minute} ${s.hour} ${s.dom} ${s.month} ${s.dow}`;
	if (!c) return raw;
	const window =
		c.beginMinute !== 0 || c.endMinute !== 23 * 60 + 59 ? ` between ${s.begin ?? '00:00'}–${s.end ?? '23:59'}` : '';
	const clock = isNum(s.minute) && isNum(s.hour) ? `${pad(s.hour)}:${pad(s.minute)}` : null;
	const everyDay = c.dom.star && c.month.star;

	if (clock && everyDay) {
		if (c.dow.star) return `daily ${clock}`;
		const days = [...c.dow.values].filter(d => d !== 7).sort((a, b) => a - b);
		if (days.length === 1) return `${DAY_NAMES[days[0]!]} ${clock}`;
		return `${days.map(d => DAY_SHORT[d]).join(', ')} ${clock}`;
	}
	if (clock && c.dow.star && c.month.star && isNum(s.dom)) return `monthly on day ${s.dom.trim()}, ${clock}`;
	if (isNum(s.minute) && everyDay && c.dow.star) {
		if (c.hour.star) return `hourly at :${pad(s.minute)}${window}`;
		const step = /^\*\/(\d+)$/.exec(s.hour.trim());
		if (step) return `every ${step[1]} h at :${pad(s.minute)}${window}`;
	}
	const minuteStep = /^\*\/(\d+)$/.exec(s.minute.trim());
	if (minuteStep && c.hour.star && everyDay && c.dow.star) return `every ${minuteStep[1]} min${window}`;
	return raw + window;
}
