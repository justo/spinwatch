import { isActorSource, isCauseBar, isMaintenanceBar, zfsCauseName, type TimelineBar } from '@spinwatch/shared';
import type { WakeCause } from '../../../api';

export type CauseKey = Pick<WakeCause, 'process' | 'source'>;

// Session bars can carry a writer's wake, so they also match their process.
export function barMatchesCause(bar: TimelineBar, key: CauseKey): boolean {
	if (isMaintenanceBar(bar)) return key.source === 'zfs' && zfsCauseName(bar.operation) === key.process;
	if (isCauseBar(bar)) return bar.source === key.source && bar.name === key.process;
	return key.source === 'process' && bar.process === key.process && (!bar.fromWake || isActorSource(bar.wakeSource));
}
