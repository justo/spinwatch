import type { PoolAccessStatus } from './poolAccess';

// Whether SpinWatch records a pool (#143). `flash_only` has no spinning member,
// so it is never monitored and cannot be switched on.
export type PoolMonitoringState = 'monitored' | 'disabled' | 'flash_only';

export type PoolMonitoring = {
	pool: string;
	state: PoolMonitoringState;
	/** Spinning members with an open membership. */
	drives: number;
	/** zpool's state line, null before the probe has reported the pool. */
	health: string | null;
	/** Whether the pool is mounted into the app, null when the probe cannot say. */
	access: PoolAccessStatus | null;
};
