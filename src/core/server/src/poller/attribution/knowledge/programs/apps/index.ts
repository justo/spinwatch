// Catalog apps — Plex, Jellyfin, the *arr stack, Nextcloud, Immich.
//
// **Deliberately empty, and staying that way.** The KB earns its keep where the
// reported identity differs from the obvious name; a container already knows
// what it is, and since #172 the probe reads its image and compose labels from
// the Docker inspect it was already making. Against that, an entry per app
// costs a pinned comm chosen by whoever built the image — TrueNAS moved the
// *arr apps from linuxserver to ghcr.io/home-operations mid-train, silently
// breaking every one — across a ~383-app catalog that grows weekly.
//
// The group stays so #174's per-group coverage stays honest about a group being
// empty on purpose, and so an app that genuinely disguises itself has a home.

// 27's libvirt-LXC containers (`container.*`) need no entry either: the probe reports
// them by cgroup as runtime `lxc`, and what runs inside is arbitrary software.

import type { Program } from '../../types';

export const appsPrograms: Program[] = [];
