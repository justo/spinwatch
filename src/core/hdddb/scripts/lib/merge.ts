import type { DriveSpec } from '@spinwatch/shared';

export type FamilyMatch = Pick<DriveSpec, 'name' | 'match'>;
export type LocalMatch = FamilyMatch & { local_family?: true };
export type Overlay = Omit<DriveSpec, 'name' | 'match'> & { name_match: string; model_match?: string };

// Local corrections run first; upstream order is preserved for every other model.
export function mergeFamilies(upstream: FamilyMatch[], overlays: Overlay[], matches: LocalMatch[] = []) {
	const names = new Set(upstream.map(entry => entry.name));
	for (const [i, entry] of matches.entries()) {
		if (Object.keys(entry).some(key => key !== 'name' && key !== 'match' && key !== 'local_family'))
			throw Error(`matches[${i}]: only name, match and local_family are allowed; power data belongs in overlays`);
		if (entry.local_family !== undefined && entry.local_family !== true)
			throw Error(`matches[${i}]: local_family must be true when specified`);
		if (!entry.local_family && !names.has(entry.name))
			throw Error(`matches[${i}]: unknown upstream family ${entry.name}`);
		if (typeof entry.match !== 'string' || !entry.match.startsWith('^') || !entry.match.endsWith('$'))
			throw Error(`matches[${i}]: local model regex must be anchored`);
		new RegExp(entry.match, 'i');
	}
	const compiled = overlays.map(overlay => ({ overlay, re: new RegExp(overlay.name_match, 'i') }));
	const local = matches.map(entry => ({ name: entry.name, match: `^(?:${entry.match})$` }));
	return [...local, ...upstream].flatMap(entry => {
		const entries: { spec: DriveSpec; overlay?: Overlay }[] = [];
		for (const { overlay, re } of compiled) {
			if (!re.test(entry.name)) continue;
			const scope = overlay.model_match;
			const match = scope === undefined ? entry.match : `^(?=(?:${entry.match}))(?:${scope})$`;
			const spec: DriveSpec = { name: entry.name, match };
			for (const field of ['power_mgmt', 'states', 'notes', 'tip', 'variants'] as const) {
				if (overlay[field] !== undefined) Object.assign(spec, { [field]: overlay[field] });
			}
			entries.push({ spec, overlay });
			if (scope === undefined) return entries;
		}
		entries.push({ spec: { ...entry } });
		return entries;
	});
}
