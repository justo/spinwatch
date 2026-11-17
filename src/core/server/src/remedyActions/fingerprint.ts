import { createHash } from 'node:crypto';
import type { ManagedPlan } from '@spinwatch/shared';

// The probe recomputes this over the plan it receives (internal/remedies/plan.go).
// Built field by field in the canonical order, never from the object as given,
// so a key added or reordered anywhere cannot change what is hashed.
export function canonicalPlan(p: ManagedPlan): string {
	return JSON.stringify({
		remedy: p.remedy,
		init_scripts: p.init_scripts.map(e => ({
			command: e.command,
			when: e.when,
			timeout: e.timeout,
			comment: e.comment,
		})),
		cron_jobs: p.cron_jobs.map(e => ({
			command: e.command,
			description: e.description,
			user: e.user,
			schedule: {
				minute: e.schedule.minute,
				hour: e.schedule.hour,
				dom: e.schedule.dom,
				month: e.schedule.month,
				dow: e.schedule.dow,
			},
		})),
		run_after_apply: p.run_after_apply,
	});
}

// JSON.stringify and Go agree byte for byte only on printable ASCII, which the
// probe enforces; refusing anything else here keeps a mismatch from reaching it.
export function planFingerprint(p: ManagedPlan): string {
	const canonical = canonicalPlan(p);
	if (!/^[\x20-\x7e]*$/.test(canonical)) throw new Error('managed plan is not printable ASCII');
	return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}
