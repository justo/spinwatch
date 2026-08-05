// Catalog apps — Plex, Jellyfin, the *arr stack, Nextcloud, Immich.
//
// Anchored on container name rather than comm, since the process inside a
// container is whatever the image author chose. github.com/truenas/charts is a
// published catalog of the app names, which makes this the cheapest breadth
// available once the matching side is proven.

import type { Program } from '../../types';

export const appsPrograms: Program[] = [];
