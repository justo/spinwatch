import type { CauseSource } from '../../api';

// Both detail surfaces live at /processes/:id. A process is addressed by its
// numeric identity; a cause with no process — ZFS maintenance, a txg flush, a
// journal daemon — by `<source>:<name>`, which cannot collide with a number.

export type DetailTarget = { kind: 'process'; id: number } | { kind: 'cause'; source: CauseSource; name: string };

const CAUSE_SOURCES: CauseSource[] = ['zfs', 'txg', 'journal'];

export const processPath = (id: number): string => `/processes/${id}`;

export const causePath = (source: CauseSource, name: string): string =>
	`/processes/${source}:${encodeURIComponent(name)}`;

export function parseDetailId(raw: string | undefined): DetailTarget | null {
	if (!raw) return null;
	const numeric = Number.parseInt(raw, 10);
	if (String(numeric) === raw && Number.isFinite(numeric)) return { kind: 'process', id: numeric };

	const at = raw.indexOf(':');
	if (at < 0) return null;
	const source = raw.slice(0, at) as CauseSource;
	// `useParams` hands back a decoded value, but a name that itself contains a
	// percent escape survives the round trip only if we decode defensively.
	const name = safeDecode(raw.slice(at + 1));
	if (!CAUSE_SOURCES.includes(source) || name === '') return null;
	return { kind: 'cause', source, name };
}

function safeDecode(v: string): string {
	try {
		return decodeURIComponent(v);
	} catch {
		return v;
	}
}
