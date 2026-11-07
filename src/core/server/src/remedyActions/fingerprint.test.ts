import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ManagedPlan } from '@spinwatch/shared';
import { managedSpindown } from '../remedies/spindown/managed';
import { canonicalPlan, planFingerprint } from './fingerprint';

const VECTOR = join(import.meta.dir, '../../../../probe/internal/remedies/testdata/fingerprint.json');

describe('plan fingerprint', () => {
	test('matches the vector the probe tests against', () => {
		const v = JSON.parse(readFileSync(VECTOR, 'utf8')) as { plan: ManagedPlan; canonical: string; fingerprint: string };
		expect(canonicalPlan(v.plan)).toBe(v.canonical);
		expect(planFingerprint(v.plan)).toBe(v.fingerprint);
	});

	test('key order and extra keys in the input do not move it', () => {
		const p = managedSpindown();
		const shuffled = JSON.parse(
			JSON.stringify({
				run_after_apply: p.run_after_apply,
				extra: 1,
				cron_jobs: p.cron_jobs,
				init_scripts: p.init_scripts,
				remedy: p.remedy,
			}),
		) as ManagedPlan;
		expect(planFingerprint(shuffled)).toBe(planFingerprint(p));
	});

	test('any change to what is applied moves it', () => {
		const base = planFingerprint(managedSpindown());
		const p = managedSpindown();
		p.cron_jobs[1]!.schedule.minute = '17';
		expect(planFingerprint(p)).not.toBe(base);
	});

	test('refuses what the probe could encode differently', () => {
		const p = managedSpindown();
		p.init_scripts[0]!.comment += '  ';
		expect(() => planFingerprint(p)).toThrow();
	});
});
