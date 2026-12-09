// Stage 3 — group.
//
// Collapses events sharing one identity and dataset into an AttributionGroup, counting
// the distinct wall-clock seconds it read and wrote in (#646) and tracking the
// first/last time that identity was seen in the window. Insertion order is
// preserved so the output is deterministic.

import type { EnrichedEvent, PipelineContext, TimedGroup } from '../pipeline';
import { signatureFingerprint } from '../knowledge/registry';

export function group(events: EnrichedEvent[], _ctx: PipelineContext): TimedGroup[] {
	const groups = new Map<string, TimedGroup>();

	for (const e of events) {
		const { process, containerId, containerName } = e.identity;
		const { cgroupPath } = e; // not on e.identity, which carries only enrich's three fields

		// Keyed on cgroupPath because persistence hashes it — without it two units
		// merge into one group carrying whichever cgroup arrived first.
		const key = `${process}\x1f${containerId}\x1f${containerName}\x1f${cgroupPath}\x1f${e.dataset ?? ''}`;

		const existing = groups.get(key);
		if (existing) {
			(e.op === 'read' ? existing.readAt : existing.writeAt).add(e.atUnix);
			if (e.atUnix < existing.firstUnix) existing.firstUnix = e.atUnix;
			if (e.atUnix > existing.lastUnix) existing.lastUnix = e.atUnix;
		} else {
			groups.set(key, {
				process_name: process,
				rawProcess: e.rawProcess,
				container_id: containerId,
				container_name: containerName,
				pid: e.pid,
				dataset: e.dataset,
				readSeconds: 0,
				writeSeconds: 0,
				readAt: new Set(e.op === 'read' ? [e.atUnix] : []),
				writeAt: new Set(e.op === 'read' ? [] : [e.atUnix]),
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

	for (const g of groups.values()) {
		g.readSeconds = g.readAt.size;
		g.writeSeconds = g.writeAt.size;
	}
	return [...groups.values()];
}
