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
// what the unit file in source says.
//
// The real fix is deployment-side: the probe runs with `cgroup: host`
// (infra/docker-compose.yml), so the kernel renders host-absolute paths and
// nothing needs recovering. Stripping the escape prefix here is a **lossy
// fallback** for a probe started without it, and it is only correct when the
// common ancestor is the cgroup root. It is not, for example, when the probe
// sits at `/system.slice/docker-<id>.scope` and the target at
// `/system.slice/middlewared.service`: the kernel emits `/../middlewared.service`
// — one `..` to the shared `/system.slice` — and stripping it yields
// `/middlewared.service`, a path that exists nowhere. That misses the anchor
// rather than mismatching it, so the failure is a silent non-recognition.
// Recovering it properly would mean learning the probe's own cgroup root; see
// the note in docs/PROBE-STANDALONE.md.
export function canonicalCgroupPath(raw: string): string {
	if (raw === '') return '';
	const trimmed = raw.trim().replace(CGROUP_NS_ESCAPE, '');
	// An escape-only path ("/..") carries no unit information.
	return trimmed === '/' ? '' : trimmed;
}
