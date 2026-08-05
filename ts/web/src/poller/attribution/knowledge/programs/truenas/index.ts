// Shipped by TrueNAS itself — middlewared and the daemons it spawns.
//
// Source of truth is github.com/truenas/middleware and the component repos
// tagged alongside it (zettarepl, ixdiagnose, midcli, truenas_verify). Every
// component repo carries the same `TS-<release>` tag, so one version string
// checks out the whole tree consistently.

import type { Program } from '../../types';
import { middlewared } from './middlewared';

export const truenasPrograms: Program[] = [middlewared];
