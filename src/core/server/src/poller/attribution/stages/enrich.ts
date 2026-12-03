// Stage 2 — enrich.
//
// Gives each event its best available identity, and annotates it with what the
// knowledge base recognises.
//
// Two distinct questions are answered here, in order:
//
//   what is this?  — the knowledge base (#78). A matched program contributes a
//     `knownCause` id, and when it declares a displayName it also settles the
//     identity (this is how `asyncio_loop` becomes `middlewared`). A program
//     that recognises without renaming leaves identity to the chain below.
//
//   who is this?   — the enricher chain (#68), tried in registry order, first
//     hit wins, its name recorded as enrichmentSource.
//
// The KB runs first because a recognised program is the most specific signal we
// have; falling through to the generic-name heuristics would be a downgrade.
// Both must run before grouping, since identity is the group key.

import type { NormalizedEvent, EnrichedEvent, PipelineContext } from '../pipeline';
import { enrichers } from '../enrichers';
import { matcher, programById } from '../knowledge/registry';

export function enrich(events: NormalizedEvent[], ctx: PipelineContext): EnrichedEvent[] {
	return events.map(e => {
		const base: EnrichedEvent = {
			...e,
			identity: {
				process: e.process,
				containerId: e.containerId,
				containerName: e.containerName,
			},
			enrichmentSource: null,
			knownCause: null,
		};

		const match = matcher.match({
			process: e.process,
			rawProcess: e.rawProcess,
			commandLine: e.commandLine,
			parentProcess: e.parentProcess,
			containerName: e.containerName,
			cgroupPath: e.cgroupPath,
			runtime: e.runtime,
			userId: e.userId,
			path: e.path,
			// A listing is a read to every signature.
			op: e.op === 'write' ? 'write' : 'read',
		});

		if (match) {
			base.knownCause = match.programId;
			const displayName = programById(match.programId)?.displayName;
			if (displayName) {
				return {
					...base,
					identity: { ...base.identity, process: displayName },
					enrichmentSource: 'knowledge',
				};
			}
		}

		for (const enricher of enrichers) {
			const identity = enricher.apply(base, ctx);
			if (identity) {
				return { ...base, identity, enrichmentSource: enricher.name };
			}
		}
		return base;
	});
}
