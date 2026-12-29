import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { api, AUTH_EXPIRED_EVENT, SessionExpiredError } from '.';

const helpers: [string, () => Promise<unknown>][] = [
	['request', () => api.getDisks()],
	['request (POST)', () => api.ackAlert(1)],
	['requestWithReason', () => api.setPoolMonitored('tank', false)],
	['confirmedAction', () => api.undoRemedy('apm' as never)],
	['maintenanceRequest', () => api.resetDatabase()],
	['deleteChangeMarker', () => api.deleteChangeMarker(1)],
];

const fetchMock = vi.mocked(globalThis.fetch);
const expired = vi.fn();

beforeEach(() => {
	expired.mockClear();
	window.addEventListener(AUTH_EXPIRED_EVENT, expired);
});

afterEach(() => {
	window.removeEventListener(AUTH_EXPIRED_EVENT, expired);
	fetchMock.mockReset();
	fetchMock.mockImplementation(() => Promise.reject(new Error('fetch is stubbed in unit tests')));
});

describe.each(helpers)('%s', (_name, call) => {
	test('401 fires the session-expired event exactly once and rejects as expired', async () => {
		fetchMock.mockResolvedValueOnce(new Response('{"error":"nope"}', { status: 401 }));
		const err = await call().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(SessionExpiredError);
		expect(expired).toHaveBeenCalledTimes(1);
	});

	test.each([403, 404, 500, 502])('%i rejects without logging out', async status => {
		fetchMock.mockResolvedValueOnce(new Response('<html>bad gateway</html>', { status }));
		const err = await call().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(SessionExpiredError);
		expect(expired).not.toHaveBeenCalled();
	});

	test('a network failure rejects without logging out', async () => {
		fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
		await expect(call()).rejects.toThrow('Failed to fetch');
		expect(expired).not.toHaveBeenCalled();
	});
});

test('a 500 with a JSON reason surfaces the reason', async () => {
	fetchMock.mockResolvedValueOnce(Response.json({ error: 'pool is exported' }, { status: 500 }));
	await expect(api.setPoolMonitored('tank', true)).rejects.toThrow('pool is exported');
	expect(expired).not.toHaveBeenCalled();
});

test.each([
	['request', () => api.getDisks()],
	['requestWithReason', () => api.setPoolMonitored('tank', false)],
	['confirmedAction', () => api.undoRemedy('apm' as never)],
	['maintenanceRequest', () => api.resetDatabase()],
])('%s rejects a 200 whose body is not JSON', async (_name, call) => {
	fetchMock.mockResolvedValueOnce(new Response('<!doctype html><title>proxy</title>', { status: 200 }));
	await expect(call()).rejects.toBeInstanceOf(Error);
	expect(expired).not.toHaveBeenCalled();
});

test('simultaneous 401s each fire the event and none resolves', async () => {
	fetchMock.mockImplementation(() => Promise.resolve(new Response(null, { status: 401 })));
	const results = await Promise.allSettled([api.getDisks(), api.getStats(), api.getAlerts()]);
	expect(results.every(r => r.status === 'rejected')).toBe(true);
	expect(expired).toHaveBeenCalledTimes(3);
});
