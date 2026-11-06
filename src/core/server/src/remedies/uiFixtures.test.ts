import { describe, expect, test } from 'bun:test';
import type { RemedyArtefact, RemedyVariant } from '@spinwatch/shared';
import { REMEDY } from '../../../ui/e2e/remedies';
import { remedyFixture } from '../../../ui/src/test/remedyFixture';
import { planSpindown } from './spindown/plan';
import type { HostPool } from './types';

// The UI's hand-trimmed fixtures may drop artefacts, steps and script lines, but
// every title, step and value they keep must be what the server actually renders.
function real(variant: RemedyVariant): RemedyVariant {
	const host = variant.host as { pool: string; kind: HostPool['kind'] };
	return planSpindown({ hostPools: [{ pool: host.pool, kind: host.kind }] }).variants[0]!;
}

function drift(fixture: RemedyVariant): string[] {
	const actual = real(fixture);
	const out: string[] = [];
	const byId = new Map<string, RemedyArtefact>([...actual.artefacts, actual.undo].map(a => [a.id, a]));
	for (const a of [...fixture.artefacts, fixture.undo]) {
		const r = byId.get(a.id);
		if (!r) {
			out.push(`${a.id}: no such artefact`);
			continue;
		}
		if (a.title !== r.title) out.push(`${a.id}: title "${a.title}" ≠ "${r.title}"`);
		if (a.kind === 'steps' && r.kind === 'steps') {
			for (const s of a.steps) {
				if (!r.steps.some(x => x.text === s.text && x.value === s.value))
					out.push(`${a.id}: step ${JSON.stringify(s)}`);
			}
		}
	}
	return out;
}

describe('UI remedy fixtures match the rendered plan', () => {
	test('vitest fixture', () => {
		const variants = remedyFixture().diy?.variants ?? [];
		expect(variants.length).toBeGreaterThan(0);
		expect(variants.flatMap(drift)).toEqual([]);
		expect(variants[0]!.host.reason).toBe(real(variants[0]!).host.reason);
	});

	test('Playwright fixture', () => {
		const variants = (REMEDY.diy.variants as RemedyVariant[]).map(v => ({ ...v, host: { ...v.host } }));
		expect(variants.flatMap(drift)).toEqual([]);
	});
});
