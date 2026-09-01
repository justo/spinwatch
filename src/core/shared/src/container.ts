// Container identity (#172) — how a compose project and service become the
// label a user recognises.

// The container fields a row may carry, in whatever shape the caller has them.
export interface ContainerIdentity {
	containerName?: string | null;
	composeProject?: string | null;
	composeService?: string | null;
}

// appNameFromProject turns a compose project into the app name a TrueNAS user
// recognises. Middleware runs `docker compose -p ix-<app_name>`, so the prefix
// is machinery — but only strip it when it is actually there, since a container
// from a hand-written compose file has a project of its own choosing.
//
// The first letter is upper-cased for display. Instance names are lower-case by
// convention ("immich", "plex-4k"); the exact strings stay available as the
// container name, which is what matches `docker ps`.
export function appNameFromProject(project: string): string {
	const name = project.startsWith('ix-') ? project.slice(3) : project;
	return name.charAt(0).toUpperCase() + name.slice(1);
}

// Last segment of a cgroup path — what systemctl calls the unit. Null when the
// path names no unit ('' or the root cgroup, where kernel threads live), so
// callers render a placeholder rather than a stray slash.
export function systemdUnitLabel(cgroupPath: string | null | undefined): string | null {
	const path = (cgroupPath ?? '').trim();
	if (path === '' || path === '/') return null;
	const last = path.slice(path.lastIndexOf('/') + 1);
	return last === '' ? null : last;
}

// containerIdentityLabel renders a container as the app it belongs to and its
// role within that app — "Immich / pgvecto" — which is the readable form of
// `ix-immich-pgvecto-1`.
//
// Falls back to the raw container name when compose labels are absent: a
// container started by `docker run` has no project, and neither does one seen
// by a probe too old to report the labels. Returns null when there is nothing
// to show, so callers can render their own placeholder.
export function containerIdentityLabel(c: ContainerIdentity): string | null {
	const project = c.composeProject ?? '';
	const service = c.composeService ?? '';
	if (project && service) return `${appNameFromProject(project)} / ${service}`;
	// A project with no service shouldn't happen — compose always sets both —
	// but half the answer still beats the container name.
	if (project) return appNameFromProject(project);
	return c.containerName || null;
}
