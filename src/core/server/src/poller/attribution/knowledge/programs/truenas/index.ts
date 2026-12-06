// Shipped by TrueNAS itself — middlewared and the daemons it spawns. Source is
// github.com/truenas/middleware and the component repos tagged alongside it
// (zettarepl, ixdiagnose, midcli, truenas_verify), all carrying the same
// `TS-<release>` tag so one string checks out the whole tree consistently.

import type { Program } from '../../types';
import { midclt } from './midclt';
import { middlewared } from './middlewared';
import { s3 } from './s3';
import { truesearch } from './truesearch';
import { webshare } from './webshare';
import { zettarepl } from './zettarepl';
import { zfstierd } from './zfstierd';

export const truenasPrograms: Program[] = [middlewared, zettarepl, zfstierd, truesearch, s3, webshare, midclt];
