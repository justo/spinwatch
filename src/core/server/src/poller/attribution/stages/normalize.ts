// Stage 1 — cleans raw events into NormalizedEvent. No grouping or judgement
// happens here. The caller sets `dataset`: eBPF rows carry it.

import type { NormalizedEvent, PipelineContext, RawEvent } from '../pipeline';
import { maskCommandLine } from '../../../secretMask';

export function normalize(events: RawEvent[], _ctx: PipelineContext): NormalizedEvent[] {
	return events.map(e => ({
		process: e.process,
		rawProcess: e.process,
		pid: e.pid,
		containerId: e.container_id ?? '',
		containerName: e.container_name ?? '',
		path: e.path,
		op: e.op === 'read' ? 'read' : 'write',
		atUnix: Math.floor(new Date(e.at).getTime() / 1000),
		dataset: null,
		commandLine: maskCommandLine(e.command_line ?? ''),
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
