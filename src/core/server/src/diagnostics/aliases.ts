export type AliasKind = 'disk' | 'pool' | 'group' | 'leaf' | 'process' | 'dataset' | 'wake' | 'device' | 'log-message';
export type AliasLabel = `${AliasKind}-${number}`;
type AliasKey = string | number;

export const ALIAS_LABEL = /^(?:disk|pool|group|leaf|process|dataset|wake|device|log-message)-\d+$/;

export type DiagnosticAlias = ((kind: AliasKind, value: AliasKey | null | undefined) => AliasLabel | null) & {
	entries: () => { label: AliasLabel; kind: AliasKind; value: AliasKey }[];
};

export function createDiagnosticAliases(): DiagnosticAlias {
	const namespaces = new Map<AliasKind, Map<AliasKey, number>>();
	const alias = (kind: AliasKind, value: AliasKey | null | undefined): AliasLabel | null => {
		if (value == null || value === '') return null;
		let aliases = namespaces.get(kind);
		if (!aliases) {
			aliases = new Map();
			namespaces.set(kind, aliases);
		}
		const existing = aliases.get(value);
		if (existing !== undefined) return `${kind}-${existing}`;
		const id = aliases.size + 1;
		aliases.set(value, id);
		return `${kind}-${id}`;
	};
	return Object.assign(alias, {
		entries: () =>
			[...namespaces].flatMap(([kind, values]) =>
				[...values].map(([value, id]) => ({ label: `${kind}-${id}` as AliasLabel, kind, value })),
			),
	});
}
