// Stage 1 — normalize.
//
// Cleans raw probe events into the pipeline's internal NormalizedEvent shape:
// container fields defaulted to '', op resolved, timestamp reduced to unix
// seconds, path mapped to its ZFS dataset, cgroup path canonicalised, and the
// richer probe signals carried through. No grouping or judgement happens here.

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
		cgroupPath: canonicalCgroupPath(e.cgroup_path ?? ''),
		containerImage: e.container_image ?? '',
		composeProject: e.compose_project ?? '',
		composeService: e.compose_service ?? '',
	}));
}

// Leading parent-directory segments, as the kernel renders a cgroup that sits
// outside the reader's cgroup namespace root.
const CGROUP_NS_ESCAPE = /^(?:\/\.\.)+/;

// The probe runs with `cgroup: host`, so /proc/<pid>/cgroup is already
// host-absolute. This is a lossy fallback for a probe started without it: the
// kernel emits one `/..` per level up to the *common ancestor*, so stripping the
// prefix only recovers the host path when that ancestor is the cgroup root.
// A probe at /system.slice/docker-<id>.scope reads middlewared as
// `/../middlewared.service` -> `/middlewared.service`, which matches nothing.
export function canonicalCgroupPath(raw: string): string {
	if (raw === '') return '';
	const trimmed = raw.trim().replace(CGROUP_NS_ESCAPE, '');
	// An escape-only path ("/..") carries no unit information.
	return trimmed === '/' ? '' : trimmed;
}
