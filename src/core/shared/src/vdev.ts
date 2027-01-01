export type VdevSeverity = 'normal' | 'warning' | 'critical';

// Only used for the colours of individual drive tracks.
export function vdevSeverity(state: string | null | undefined): VdevSeverity {
	if (!state) return 'normal';
	switch (state.toUpperCase()) {
		case 'ONLINE':
			return 'normal';
		case 'FAULTED':
		case 'UNAVAIL':
		case 'REMOVED':
		case 'OFFLINE':
			return 'critical';
		default:
			return 'warning';
	}
}
