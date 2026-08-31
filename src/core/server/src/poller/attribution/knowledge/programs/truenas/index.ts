// Shipped by TrueNAS itself — middlewared and the daemons it spawns. Source is
// github.com/truenas/middleware and the component repos tagged alongside it
// (zettarepl, ixdiagnose, midcli, truenas_verify), all carrying the same
// `TS-<release>` tag so one string checks out the whole tree consistently.

import type { Program } from '../../types';
import { middlewared } from './middlewared';

export const truenasPrograms: Program[] = [middlewared];
