import { describe, it, expect } from 'vitest';
import { POWER_STATES, vdevSeverity } from '@spinwatch/shared';
import { paletteFor } from './powerStatePalette';

describe('vdevSeverity', () => {
	it('treats no reading as normal', () => {
		// A pool-less drive, a probe predating #209, or a pool whose status could
		// not be read. None of those are evidence of a problem.
		expect(vdevSeverity(null)).toBe('normal');
		expect(vdevSeverity(undefined)).toBe('normal');
		expect(vdevSeverity('')).toBe('normal');
	});

	it('grades zpool states', () => {
		expect(vdevSeverity('ONLINE')).toBe('normal');
		expect(vdevSeverity('DEGRADED')).toBe('warning');
		for (const s of ['FAULTED', 'UNAVAIL', 'REMOVED', 'OFFLINE']) {
			expect(vdevSeverity(s)).toBe('critical');
		}
	});

	it('is case-insensitive', () => {
		expect(vdevSeverity('faulted')).toBe('critical');
	});

	// zpool's vocabulary is stable but not closed. An unknown state is worth
	// showing rather than silently treating as healthy.
	it('fails an unrecognised state toward visible', () => {
		expect(vdevSeverity('SPLIT')).toBe('warning');
	});
});

describe('paletteFor tinting', () => {
	const keys = POWER_STATES.map(s => s.key);

	it('defaults to the untinted ramp so existing callers are unchanged', () => {
		for (const k of keys) {
			expect(paletteFor(k)).toEqual(paletteFor(k, 'normal'));
		}
	});

	it('returns a distinct colour per severity for every real power state', () => {
		for (const k of keys.filter(k => k !== 'unknown')) {
			const normal = paletteFor(k, 'normal').fill;
			const warning = paletteFor(k, 'warning').fill;
			const critical = paletteFor(k, 'critical').fill;
			expect(new Set([normal, warning, critical]).size).toBe(3);
		}
	});

	it('always yields real hex colours', () => {
		for (const sev of ['normal', 'warning', 'critical'] as const) {
			for (const k of keys) {
				expect(paletteFor(k, sev).fill).toMatch(/^#[0-9A-Fa-f]{6}$/);
				expect(paletteFor(k, sev).text).toMatch(/^#[0-9A-Fa-f]{6}$/);
			}
		}
	});

	// The whole point of tinting rather than recolouring: the timeline still has
	// to read as a power-state chart. Lightness must keep its ordering within
	// each ramp, or "when was this drive asleep" stops being answerable.
	it('preserves the brightness ordering inside every ramp', () => {
		const luma = (hex: string) => {
			const n = parseInt(hex.slice(1), 16);
			return 0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255);
		};
		for (const sev of ['normal', 'warning', 'critical'] as const) {
			const active = luma(paletteFor('active', sev).fill);
			const standby = luma(paletteFor('standby', sev).fill);
			const sleep = luma(paletteFor('sleep', sev).fill);
			expect(active).toBeGreaterThan(standby);
			expect(standby).toBeGreaterThan(sleep);
		}
	});

	// "No data" means we were not watching. Tinting it would claim knowledge we
	// do not have, and would paint a faulted drive's monitoring gap solid red.
	it('never tints the no-data state', () => {
		const base = paletteFor('unknown', 'normal');
		expect(paletteFor('unknown', 'warning')).toEqual(base);
		expect(paletteFor('unknown', 'critical')).toEqual(base);
	});
});
