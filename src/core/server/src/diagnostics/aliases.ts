type AliasKind = 'disk' | 'pool' | 'group' | 'leaf' | 'process' | 'dataset' | 'wake' | 'device' | 'log-message';

export type DiagnosticAlias = (
	kind: AliasKind,
	value: string | number | null | undefined,
) => `${AliasKind}-${number}` | null;

export function createDiagnosticAliases(): DiagnosticAlias {
	const namespaces = new Map<AliasKind, Map<string | number, number>>();
	return (kind, value) => {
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
}
