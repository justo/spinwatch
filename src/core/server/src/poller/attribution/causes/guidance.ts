import { ZFS_KIND_GUIDANCE, zfsAttributionLabel } from './zfs';
import { TXG_ATTRIBUTION_LABEL, TXG_GUIDANCE_ID } from './txg';
import { guidanceById, guidanceView, type GuidanceView } from '../knowledge/registry';

// Which guidance a non-file cause carries, keyed as `wake_attributions` records
// it (#182). Resolved at read time, so stored rows need no guidance column.

export type CauseKey = { source: string; name: string };

const ENTRIES: [CauseKey, string][] = [
	...Object.entries(ZFS_KIND_GUIDANCE).map(([kind, id]): [CauseKey, string] => [
		{ source: 'zfs', name: zfsAttributionLabel(kind) },
		id,
	]),
	[{ source: 'txg', name: TXG_ATTRIBUTION_LABEL }, TXG_GUIDANCE_ID],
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
