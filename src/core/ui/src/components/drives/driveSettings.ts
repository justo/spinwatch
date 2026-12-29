type Row = { id: string; pool: string | null; value: string };

/** Drives off their pool's majority value, or the whole pool when it has none. */
export function differing(rows: Row[]): Set<string> {
	const out = new Set<string>();
	const pools = new Map<string, Row[]>();
	for (const r of rows) if (r.pool !== null) pools.set(r.pool, [...(pools.get(r.pool) ?? []), r]);
	for (const members of pools.values()) {
		const counts = new Map<string, number>();
		for (const m of members) counts.set(m.value, (counts.get(m.value) ?? 0) + 1);
		const usual = [...counts].find(([, n]) => n > members.length / 2)?.[0];
		for (const m of members) if (m.value !== usual) out.add(m.id);
	}
	return out;
}
