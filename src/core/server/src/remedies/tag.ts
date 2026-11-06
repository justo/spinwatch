import type { RemedyId } from '@spinwatch/shared';

// Leads an entry's init-script `comment` (max 255) or cron `description`. The DIY
// steps, detection (#427) and the managed path (#430) all share this one definition.
export const REMEDY_TAG_PREFIX = 'SpinWatch:';

export const remedyTag = (id: RemedyId): string => `${REMEDY_TAG_PREFIX}${id}`;

// The remedy an entry's comment or description names, or null for anyone else's entry.
export function taggedRemedy(text: string | null | undefined): string | null {
	const t = (text ?? '').trimStart();
	if (!t.startsWith(REMEDY_TAG_PREFIX)) return null;
	const id = t.slice(REMEDY_TAG_PREFIX.length).split(/\s/, 1)[0] ?? '';
	return id === '' ? null : id;
}
