import { api } from '../api';
import { useRequest } from './useRequest';

export function useSystemInfo() {
	return useRequest(api.getSystemInfo);
}
