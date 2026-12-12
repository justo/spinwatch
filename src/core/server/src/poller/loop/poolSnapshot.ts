import type { PoolHealth, Vdev } from '../probe-client';

type PoolStatusRecord = {
	health: string;
	status_text: string;
	errors_text: string;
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

export function mergePoolSnapshot(listed: PoolHealth[], previousHealth?: string, previousStatus?: string) {
	const lastHealth = parseRecord<string>(previousHealth);
	const lastStatus = parseRecord<PoolStatusRecord>(previousStatus);
	const health: Record<string, string> = Object.create(null);
	const status: Record<string, PoolStatusRecord> = Object.create(null);
	for (const p of listed) {
		if (p.unreadable === true) {
			const savedHealth = lastHealth[p.name];
			const savedStatus = lastStatus[p.name];
			if (Object.hasOwn(lastHealth, p.name) && typeof savedHealth === 'string') health[p.name] = savedHealth;
			if (Object.hasOwn(lastStatus, p.name) && savedStatus) status[p.name] = savedStatus;
			continue;
		}
		health[p.name] = p.health;
		status[p.name] = {
			health: p.health,
			status_text: p.status_text ?? '',
			errors_text: p.errors_text ?? '',
			vdevs: p.vdevs ?? [],
			...(typeof p.has_zvols === 'boolean' && { has_zvols: p.has_zvols }),
		};
	}
	return { health, status };
}
