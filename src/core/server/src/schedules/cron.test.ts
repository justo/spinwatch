import { describe, expect, test } from 'bun:test';
import { compileCron, cronMatches, describeCron, firedBefore, localTime, type CronSchedule } from './cron';

const cron = (minute: string, hour: string, dom = '*', month = '*', dow = '*', extra: Partial<CronSchedule> = {}) => ({
	minute,
	hour,
	dom,
	month,
	dow,
	...extra,
});

// 2026-10-04 is a Sunday.
const utc = (iso: string) => Date.parse(iso) / 1000;

describe('compileCron', () => {
	test('reads steps, ranges, lists and names', () => {
		const c = compileCron(cron('*/15', '1-3', '*', 'jan,jun', 'mon-fri'))!;
		expect([...c.minute.values]).toEqual([0, 15, 30, 45]);
		expect([...c.hour.values]).toEqual([1, 2, 3]);
		expect([...c.month.values]).toEqual([1, 6]);
		expect([...c.dow.values].sort()).toEqual([1, 2, 3, 4, 5]);
	});

	test('dow 7 is Sunday, as middleware documents it', () => {
		const c = compileCron(cron('00', '00', '*', '*', '7'))!;
		expect(cronMatches(c, { minute: 0, hour: 0, dom: 4, month: 10, dow: 0 })).toBe(true);
	});

	test('a schedule it cannot read compiles to nothing rather than a guess', () => {
		expect(compileCron(cron('61', '*'))).toBeNull();
		expect(compileCron(cron('@daily', '*'))).toBeNull();
	});

	test('a restricted dom and dow match either, like croniter', () => {
		const c = compileCron(cron('0', '0', '1', '*', '1'))!;
		expect(cronMatches(c, { minute: 0, hour: 0, dom: 1, month: 3, dow: 4 })).toBe(true);
		expect(cronMatches(c, { minute: 0, hour: 0, dom: 9, month: 3, dow: 1 })).toBe(true);
		expect(cronMatches(c, { minute: 0, hour: 0, dom: 9, month: 3, dow: 2 })).toBe(false);
	});

	test('begin/end bound the hours a TimeCronModel schedule fires in', () => {
		const c = compileCron(cron('0', '*', '*', '*', '*', { begin: '09:00', end: '18:00' }))!;
		expect(cronMatches(c, { minute: 0, hour: 9, dom: 1, month: 1, dow: 1 })).toBe(true);
		expect(cronMatches(c, { minute: 0, hour: 19, dom: 1, month: 1, dow: 1 })).toBe(false);
	});
});

describe('firedBefore', () => {
	const sundayMidnight = compileCron(cron('00', '00', '*', '*', '7'))!;

	test('fires in the system timezone, not UTC', () => {
		// 00:00 Sunday in Los Angeles is 07:00 UTC.
		expect(firedBefore(sundayMidnight, 'America/Los_Angeles', utc('2026-10-04T07:01:30Z'), 300)).toBe(
			utc('2026-10-04T07:00:00Z'),
		);
		expect(firedBefore(sundayMidnight, 'America/Los_Angeles', utc('2026-10-04T00:01:30Z'), 300)).toBeNull();
		expect(firedBefore(sundayMidnight, 'UTC', utc('2026-10-04T00:01:30Z'), 300)).toBe(utc('2026-10-04T00:00:00Z'));
	});

	test('only within the lag after the fire minute', () => {
		expect(firedBefore(sundayMidnight, 'UTC', utc('2026-10-04T00:04:59Z'), 300)).not.toBeNull();
		expect(firedBefore(sundayMidnight, 'UTC', utc('2026-10-04T00:05:01Z'), 300)).toBeNull();
		expect(firedBefore(sundayMidnight, 'UTC', utc('2026-10-03T23:59:30Z'), 300)).toBeNull();
	});

	test('an unknown timezone matches nothing', () => {
		expect(firedBefore(sundayMidnight, 'Mars/Olympus_Mons', utc('2026-10-04T00:01:00Z'), 300)).toBeNull();
	});

	test('keeps local wall-clock time across a DST change', () => {
		const daily0230 = compileCron(cron('30', '02'))!;
		// 2026-03-08 is the US spring-forward day: 02:30 does not exist, 03-09 does.
		expect(localTime(utc('2026-03-09T09:30:00Z'), 'America/Los_Angeles')!.hour).toBe(2);
		expect(firedBefore(daily0230, 'America/Los_Angeles', utc('2026-03-09T09:31:00Z'), 300)).toBe(
			utc('2026-03-09T09:30:00Z'),
		);
	});
});

describe('describeCron', () => {
	test('names the common shapes', () => {
		expect(describeCron(cron('00', '00', '*', '*', '7'))).toBe('Sundays 00:00');
		expect(describeCron(cron('30', '2'))).toBe('daily 02:30');
		expect(describeCron(cron('0', '*'))).toBe('hourly at :00');
		expect(describeCron(cron('0', '*', '*', '*', '*', { begin: '09:00', end: '18:00' }))).toBe(
			'hourly at :00 between 09:00–18:00',
		);
		expect(describeCron(cron('15', '*/6'))).toBe('every 6 h at :15');
		expect(describeCron(cron('*/10', '*'))).toBe('every 10 min');
		expect(describeCron(cron('0', '3', '1'))).toBe('monthly on day 1, 03:00');
		expect(describeCron(cron('0', '3', '*', '*', '1,3'))).toBe('Mon, Wed 03:00');
	});

	test('falls back to the raw fields', () => {
		expect(describeCron(cron('0', '3', '1-7', '*', '*'))).toBe('cron 0 3 1-7 * *');
	});
});
