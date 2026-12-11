// Programs are grouped by **origin** — who ships the software onto the user's
// system. The reasoning, and what a citation must carry, is in the
// `src/poller/attribution/knowledge/` row of src/core/server/AGENTS.md.
//
// Each group owns a barrel exporting its array, and the root registry composes
// the groups rather than importing every program — explicit, greppable and
// deterministically bundled at 500 programs as at 5.

import type { Program } from '../types';

import { truenasPrograms } from './truenas';
import { platformPrograms } from './platform';
import { sharingPrograms } from './sharing';
import { appsPrograms } from './apps';
import { clientsPrograms } from './clients';
import { spinwatchPrograms } from './spinwatch';

// Keyed so a coverage report can name a program's group without re-deriving it
// from the file path.
export const programGroups = {
	truenas: truenasPrograms,
	platform: platformPrograms,
	sharing: sharingPrograms,
	apps: appsPrograms,
	clients: clientsPrograms,
	spinwatch: spinwatchPrograms,
} satisfies Record<string, Program[]>;

export type ProgramGroup = keyof typeof programGroups;

export const allPrograms: Program[] = Object.values(programGroups).flat();

export const groupOf: ReadonlyMap<string, ProgramGroup> = new Map(
	Object.entries(programGroups).flatMap(([group, list]) => list.map(p => [p.id, group as ProgramGroup] as const)),
);
