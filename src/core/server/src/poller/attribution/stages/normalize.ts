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

// canonicalCgroupPath makes a cgroup path comparable regardless of which cgroup
// namespace the probe read it from.
//
// /proc/<pid>/cgroup is rendered *relative to the reading process's* cgroup
// namespace root. The probe runs with `pid: host` but in Docker's default
// private cgroup namespace, so a host process's cgroup is not a descendant of
// the probe's own root and the kernel emits it with `/..` segments —
// `/../../system.slice/middlewared.service` rather than
// `/system.slice/middlewared.service`. The probe already has to account for
// this when extracting container ids (`cgroupV2RelRE`).
//
// Signatures are written against the path as the *host* sees it, since that is
// what the unit file in source says. Stripping the escape prefix here is what
// makes a literal anchor match under either namespace, so an entry does not
// silently stop firing depending on how the container was started.
export function canonicalCgroupPath(raw: string): string {
	if (raw === '') return '';
	const trimmed = raw.trim().replace(CGROUP_NS_ESCAPE, '');
	// An escape-only path ("/..") carries no unit information.
	return trimmed === '/' ? '' : trimmed;
}
