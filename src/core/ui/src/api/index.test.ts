import { expect, test, vi } from 'vitest';
import { api } from '.';

test('getEvents keeps the Drives query, abort signal and array response', async () => {
	const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json([{ id: 9 }]));
	try {
		const signal = new AbortController().signal;
		expect(await api.getEvents({ disk_id: 7, from: 0, to: 100, limit: 500 }, signal)).toEqual([{ id: 9 }]);
		const [path, init] = fetch.mock.calls[0];
		expect(new URL(String(path), 'http://localhost').pathname).toBe('/api/events');
		expect(Object.fromEntries(new URL(String(path), 'http://localhost').searchParams)).toEqual({
			disk_id: '7',
			from: '0',
			to: '100',
			limit: '500',
		});
		expect(init?.signal).toBe(signal);
	} finally {
		fetch.mockRestore();
	}
});

test('getEvents sends an encoded pool and cursor and omits unset filters', async () => {
	const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json([]));
	try {
		const pool = 'mypool +%&';
		await api.getEvents({ pool, before: '100:9', limit: 1, from: undefined });
		const url = new URL(String(fetch.mock.calls[0][0]), 'http://localhost');
		expect(Object.fromEntries(url.searchParams)).toEqual({ pool, before: '100:9', limit: '1' });
	} finally {
		fetch.mockRestore();
	}
});

test('getEventsPage returns the rows and the X-Next-Cursor header, null when absent', async () => {
	const fetch = vi
		.spyOn(globalThis, 'fetch')
		.mockResolvedValueOnce(Response.json([{ id: 9 }], { headers: { 'X-Next-Cursor': '100:9' } }))
		.mockResolvedValueOnce(Response.json([{ id: 1 }]));
	try {
		expect(await api.getEventsPage({ pool: 'tank', limit: 1 })).toEqual({ events: [{ id: 9 }], nextCursor: '100:9' });
		expect(await api.getEventsPage()).toEqual({ events: [{ id: 1 }], nextCursor: null });
		expect(String(fetch.mock.calls[0][0])).toBe('/api/events?pool=tank&limit=1');
	} finally {
		fetch.mockRestore();
	}
});
