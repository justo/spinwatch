import type { PoolHealth, Vdev } from '../probe-client';

type PoolStatusRecord = {
	health: string;
	vdevs: Vdev[];
	has_zvols?: boolean;
};

function parseRecord<T>(raw: string | undefined): Record<string, T> {
	try {
		const parsed: unknown = JSON.parse(raw ?? '{}');
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, T>;
	} catch {
		// An unreadable stamp has no state to carry forward.
	}
	return {};
}

export function mergePoolSnapshot(listed: PoolHealth[], previousStatus?: string) {
	const lastStatus = parseRecord<PoolStatusRecord>(previousStatus);
	const status: Record<string, PoolStatusRecord> = Object.create(null);
	for (const p of listed) {
		if (p.unreadable === true) {
			const savedStatus = lastStatus[p.name];
			if (Object.hasOwn(lastStatus, p.name) && savedStatus) status[p.name] = savedStatus;
			continue;
		}
		status[p.name] = {
			health: p.health,
			vdevs: (p.vdevs ?? []).map(({ device, state, class: role, group, rotational }) => ({
				device,
				state,
				class: role,
				group,
				rotational,
			})),
			...(typeof p.has_zvols === 'boolean' && { has_zvols: p.has_zvols }),
		};
	}
	return status;
}
