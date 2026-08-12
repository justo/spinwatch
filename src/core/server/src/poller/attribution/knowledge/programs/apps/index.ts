// Catalog apps — Plex, Jellyfin, the *arr stack, Nextcloud, Immich.
//
// **Deliberately empty, and staying that way.** The KB earns its keep where the
// reported identity differs from the obvious name: `asyncio_loop` is
// middlewared, `smbd[10.0.0.5]` is one Samba child per client. A container is
// the opposite case — it already knows what it is, and since #172 the probe
// reads its image and its compose labels out of the Docker inspect it was
// already making, so `ix-immich-pgvecto-1` renders as "Immich / pgvecto"
// with no entry written for it.
//
// Against that, an entry per app buys little and costs a lot: the catalog is
// ~383 apps and grows weekly, each entry would pin a comm chosen by whoever
// built the image (TrueNAS moved the *arr apps from linuxserver to
// ghcr.io/home-operations mid-train, which would have silently broken every one
// of them), and a signature anchored on `ix-<app>-<service>-1` misses the moment
// a user renames the instance.
//
// The group stays in the taxonomy: it costs nothing, it keeps #174's per-group
// coverage report honest about a group being empty on purpose, and an app that
// genuinely disguises itself can still be added here.

import type { Program } from '../../types';

export const appsPrograms: Program[] = [];
