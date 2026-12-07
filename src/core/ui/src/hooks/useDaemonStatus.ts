import { api } from '../api';
import { useRequest } from './useRequest';

export function useDaemonStatus(pollMs = 30_000) {
	return useRequest(api.getDaemonStatus, { interval: pollMs });
}
