import { ZFS_KIND_GUIDANCE, zfsAttributionLabel } from './zfs';
import { TXG_ATTRIBUTION_LABEL, TXG_GUIDANCE_ID, TXG_METADATA_GUIDANCE_ID, TXG_METADATA_LABEL } from './txg';
import { SNAPSHOT_OP_GUIDANCE, SNAPSHOT_OP_LABEL } from './snapshot';
import { SMART_TEST_GUIDANCE_ID, SMART_TEST_PROCESS } from './journal';
import { guidanceById, guidanceView, programs, type GuidanceView } from '../knowledge/registry';

// Which guidance a non-file cause carries, keyed as `wake_attributions` records
// it (#182). Resolved at read time, so stored rows need no guidance column.

export type CauseKey = { source: string; name: string };

const ENTRIES: [CauseKey, string][] = [
	...Object.entries(ZFS_KIND_GUIDANCE).map(([kind, id]): [CauseKey, string] => [
		{ source: 'zfs', name: zfsAttributionLabel(kind) },
		id,
	]),
	[{ source: 'txg', name: TXG_ATTRIBUTION_LABEL }, TXG_GUIDANCE_ID],
	[{ source: 'txg', name: TXG_METADATA_LABEL }, TXG_METADATA_GUIDANCE_ID],
	...(Object.keys(SNAPSHOT_OP_LABEL) as (keyof typeof SNAPSHOT_OP_LABEL)[]).map((op): [CauseKey, string] => [
		{ source: 'zfs', name: SNAPSHOT_OP_LABEL[op] },
		SNAPSHOT_OP_GUIDANCE[op],
	]),
	[{ source: 'journal', name: SMART_TEST_PROCESS }, SMART_TEST_GUIDANCE_ID],
	// A daemon the KB recognises is recorded under its displayName (causes/journal.ts),
	// so that name finds its program's guidance (#180).
	...programs
		.filter(p => p.displayName)
		.map((p): [CauseKey, string] => [{ source: 'journal', name: p.displayName! }, p.id]),
];

const keyOf = (k: CauseKey) => `${k.source}\0${k.name}`;
const BY_CAUSE = new Map(ENTRIES.map(([k, id]) => [keyOf(k), id]));

export function causeGuidanceId(source: string, name: string): string | null {
	return BY_CAUSE.get(keyOf({ source, name })) ?? null;
}

export function causeGuidance(source: string, name: string): GuidanceView | null {
	const id = causeGuidanceId(source, name);
	const g = id ? guidanceById(id) : undefined;
	return g ? guidanceView(g) : null;
}

export function causesWithGuidance(id: string): CauseKey[] {
	return ENTRIES.filter(([, g]) => g === id).map(([k]) => k);
}

export const causeGuidanceIds: readonly string[] = [...new Set(ENTRIES.map(([, id]) => id))];
