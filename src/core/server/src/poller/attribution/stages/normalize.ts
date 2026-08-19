// Stage 1 — normalize.
//
// Cleans raw probe events into the pipeline's internal NormalizedEvent shape:
// container fields defaulted to '', op resolved, timestamp reduced to unix
// seconds, path mapped to its ZFS dataset, and the richer probe signals carried
// through. No grouping or judgement happens here.

import type { ProbeEvent } from '../../probe-client';
import type { NormalizedEvent, PipelineContext } from '../pipeline';
import { resolveDataset } from '../dataset';

export function normalize(events: ProbeEvent[], ctx: PipelineContext): NormalizedEvent[] {
	return events.map(e => ({
		process: e.process,
		rawProcess: e.process,
		pid: e.pid,
		containerId: e.container_id ?? '',
		containerName: e.container_name ?? '',
		path: e.path,
		// Events from probes that predate op tagging count as writes — the only op
		// they could observe.
		op: e.op === 'read' ? 'read' : 'write',
		atUnix: Math.floor(new Date(e.at).getTime() / 1000),
		dataset: resolveDataset(e.path, ctx.mountTable),
		commandLine: e.command_line ?? '',
		executable: e.executable ?? '',
		parentPid: e.parent_pid ?? 0,
		parentProcess: e.parent_process ?? '',
		userId: e.user_id ?? null,
		runtime: e.runtime ?? '',
		containerImage: e.container_image ?? '',
		composeProject: e.compose_project ?? '',
		composeService: e.compose_service ?? '',
	}));
}
