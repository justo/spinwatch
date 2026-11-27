// Guidance for causes the probe names outright, so there is nothing to match
// (#182). Never feeds `signatureFingerprint`; ids share a namespace with programs.

import type { Guidance } from '../types';
import { zfsExpand, zfsInitialize, zfsRebuild, zfsResilver, zfsScrub, zfsTrim } from './zfs';
import { zfsMetadataSync, zfsTxgSync } from './txg';
import { zfsSnapshot, zfsSnapshotDestroy } from './snapshot';
import { smartTest } from './smart';

export const guidanceOnly: Guidance[] = [
	zfsScrub,
	zfsResilver,
	zfsRebuild,
	zfsTrim,
	zfsInitialize,
	zfsExpand,
	zfsTxgSync,
	zfsMetadataSync,
	zfsSnapshot,
	zfsSnapshotDestroy,
	smartTest,
];
