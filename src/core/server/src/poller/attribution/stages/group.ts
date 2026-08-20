// Stage 3 — group.
//
// Collapses events sharing one identity into a single AttributionGroup, tallying
// reads and writes and tracking the first/last time that identity was seen in
// the window. Insertion order is preserved so the output is deterministic.

import type { EnrichedEvent, AttributionGroup, PipelineContext } from '../pipeline';
import { signatureFingerprint } from '../knowledge/registry';

export function group(events: EnrichedEvent[], _ctx: PipelineContext): AttributionGroup[] {
	const groups = new Map<string, AttributionGroup>();

	for (const e of events) {
		const { process, containerId, containerName } = e.identity;
		// From the event, not e.identity — that sub-object carries only the three
		// fields enrich needs to rewrite, while cgroupPath rides on the event.
		const { cgroupPath } = e;
		// cgroupPath is part of the key because it is part of the identity hash
		// (see db/identities.ts). Leaving it out would merge two processes that
		// persistence then stores as separate identities, and the surviving group
		// would carry whichever cgroup happened to arrive first — naming the wrong
		// unit for the case the anchor exists to tell apart (#176).
		const key = `${process}\x1f${containerId}\x1f${containerName}\x1f${cgroupPath}`;

		const existing = groups.get(key);
		if (existing) {
			if (e.op === 'read') existing.readCount++;
			else existing.writeCount++;
			if (e.atUnix < existing.firstUnix) existing.firstUnix = e.atUnix;
			if (e.atUnix > existing.lastUnix) existing.lastUnix = e.atUnix;
			if (existing.dataset === null) existing.dataset = e.dataset;
		} else {
			groups.set(key, {
				process_name: process,
				rawProcess: e.rawProcess,
				container_id: containerId,
				container_name: containerName,
				pid: e.pid,
				dataset: e.dataset,
				readCount: e.op === 'read' ? 1 : 0,
				writeCount: e.op === 'read' ? 0 : 1,
				firstUnix: e.atUnix,
				lastUnix: e.atUnix,
				enrichmentSource: e.enrichmentSource,
				knownCause: e.knownCause,
				identity: {
					rawProcess: e.rawProcess,
					commandLine: e.commandLine,
					parentProcess: e.parentProcess,
					containerId: e.containerId,
					containerName: e.containerName,
					containerImage: e.containerImage,
					composeProject: e.composeProject,
					composeService: e.composeService,
					cgroupPath: e.cgroupPath,
					runtime: e.runtime,
					userId: e.userId,
					process,
					samplePath: e.path,
					knownCause: e.knownCause,
					kbFingerprint: signatureFingerprint,
				},
			});
		}
	}

	return [...groups.values()];
}
