import { isCauseBar, isMaintenanceBar, zfsCauseName, type TimelineBar } from '@spinwatch/shared';
import type { AttributionSource } from '../../../api';

// A Wake Causes row: what `wake_attributions` recorded, grouped by name.
export interface CauseKey {
	process: string;
	source: AttributionSource;
}

// Whether a bar is an event of a cause. Names line up with the server's own
// joins: a session shares its attribution's `process_name`, and a ZFS cause is
// `'ZFS ' || kind` of the span it came from (see `src/timeline/activity.ts`).
export function barMatchesCause(bar: TimelineBar, key: CauseKey): boolean {
	if (isMaintenanceBar(bar)) return key.source === 'zfs' && zfsCauseName(bar.operation) === key.process;
	if (isCauseBar(bar)) return bar.source === key.source && bar.name === key.process;
	return key.source === (bar.wakeSource ?? 'file') && bar.process === key.process;
}
