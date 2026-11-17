import { describe, expect, spyOn, test } from 'bun:test';
import { createLoginRateLimiter } from './index';

describe('password attempt reservations', () => {
	test('pending checks consume the budget before any result arrives', () => {
		const limiter = createLoginRateLimiter({ maxAttempts: 2 });
		const first = limiter.reserve('client');
		const second = limiter.reserve('client');
		if (!first.allowed || !second.allowed) throw new Error('first two attempts must be admitted');
		expect(limiter.reserve('client').allowed).toBe(false);
		expect(first.finish(false)).toBe(false);
		expect(second.finish(false)).toBe(true);
		expect(second.finish(false)).toBe(false);
		expect(limiter.reserve('client').allowed).toBe(false);
	});

	test('success clears failures while retaining other pending reservations', () => {
		const limiter = createLoginRateLimiter({ maxAttempts: 3 });
		const failed = limiter.reserve('client');
		if (!failed.allowed) throw new Error('first attempt must be admitted');
		failed.finish(false);
		const success = limiter.reserve('client');
		const pending = limiter.reserve('client');
		if (!success.allowed || !pending.allowed) throw new Error('remaining attempts must be admitted');
		expect(limiter.reserve('client').allowed).toBe(false);
		success.finish(true);
		expect(limiter.reserve('client').allowed).toBe(true);
		expect(limiter.reserve('client').allowed).toBe(true);
		expect(limiter.reserve('client').allowed).toBe(false);
	});

	test('an expired result cannot reset the replacement window', () => {
		const clock = spyOn(Date, 'now').mockReturnValue(1_000);
		try {
			const limiter = createLoginRateLimiter({ maxAttempts: 1, windowMs: 1_000 });
			const old = limiter.reserve('client');
			if (!old.allowed) throw new Error('first attempt must be admitted');
			clock.mockReturnValue(2_000);
			const current = limiter.reserve('client');
			if (!current.allowed) throw new Error('expired window must admit a new attempt');
			current.finish(false);
			old.finish(true);
			expect(limiter.reserve('client')).toEqual({ allowed: false, retryAfterSeconds: 1 });
			clock.mockReturnValue(3_000);
			expect(limiter.reserve('client').allowed).toBe(true);
		} finally {
			clock.mockRestore();
		}
	});
});

describe('forgetting addresses (#491)', () => {
	test('an expired bucket is dropped, so an address that failed once is not kept forever', () => {
		const now = spyOn(Date, 'now').mockReturnValue(0);
		try {
			const limiter = createLoginRateLimiter({ maxAttempts: 1, windowMs: 1000 });
			const a = limiter.reserve('a');
			if (!a.allowed) throw new Error('first attempt must be admitted');
			a.finish(false);
			expect(limiter.reserve('a').allowed).toBe(false);
			expect(limiter.tracked()).toBe(1);
			now.mockReturnValue(2000);
			limiter.reserve('b');
			expect(limiter.tracked()).toBe(1);
		} finally {
			now.mockRestore();
		}
	});
});
