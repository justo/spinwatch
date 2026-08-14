// Knowledge base — program taxonomy.
//
// Programs are grouped by **origin**: who ships the software onto the user's
// system. Not by repo (client-side software and catalog apps have none), and
// not by `category` (that field already exists, and it is a UI grouping that
// can be re-cut without moving files).
//
// Origin is the useful axis because it is how the work batches, how coverage is
// reported (#174 grades each group separately, so "which batch is thin" is
// answerable), and how source evidence maps: for everything TrueNAS ships,
// a group corresponds almost one-to-one with a repo under github.com/truenas.
//
// Each group owns a barrel exporting its array. The root registry composes the
// groups rather than importing every program, which keeps the explicit,
// greppable, deterministically-bundled property that matters at 5 programs
// working the same way at 500.

import type { Program } from '../types';

import { truenasPrograms } from './truenas';
import { platformPrograms } from './platform';
import { sharingPrograms } from './sharing';
import { appsPrograms } from './apps';
import { clientsPrograms } from './clients';

// Keyed so a coverage report can name the group a program came from without
// re-deriving it from the file path.
export const programGroups = {
	truenas: truenasPrograms,
	platform: platformPrograms,
	sharing: sharingPrograms,
	apps: appsPrograms,
	clients: clientsPrograms,
} satisfies Record<string, Program[]>;

export type ProgramGroup = keyof typeof programGroups;

export const allPrograms: Program[] = Object.values(programGroups).flat();

// Reverse index, so the digest and the corpus report can attribute a program to
// its group in one lookup.
export const groupOf: ReadonlyMap<string, ProgramGroup> = new Map(
	Object.entries(programGroups).flatMap(([group, list]) => list.map(p => [p.id, group as ProgramGroup] as const)),
);
