import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useRequest } from './useRequest';

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function deferred<T>(): Deferred<T> {
	let resolve!: (v: T) => void;
	let reject!: (e: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('useRequest', () => {
	test('a failed refresh keeps the last data, and a later success clears the error', async () => {
		const read = vi
			.fn<(s: AbortSignal) => Promise<string>>()
			.mockResolvedValueOnce('first')
			.mockRejectedValueOnce(new Error('offline'))
			.mockResolvedValueOnce('second');
		const { result } = renderHook(() => useRequest(read));
		await waitFor(() => expect(result.current.data).toBe('first'));
		expect(result.current.error).toBeUndefined();

		act(() => result.current.retry());
		await waitFor(() => expect(result.current.error).toBe('offline'));
		expect(result.current.data).toBe('first');
		expect(result.current.pending).toBe(false);

		act(() => result.current.retry());
		await waitFor(() => expect(result.current.data).toBe('second'));
		expect(result.current.error).toBeUndefined();
	});

	test('a retry that fails again keeps reporting the error', async () => {
		const read = vi.fn<(s: AbortSignal) => Promise<string>>().mockRejectedValue(new Error('still down'));
		const { result } = renderHook(() => useRequest(read));
		await waitFor(() => expect(result.current.error).toBe('still down'));
		act(() => result.current.retry());
		await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(result.current.pending).toBe(false));
		expect(result.current.error).toBe('still down');
		expect(result.current.data).toBeUndefined();
	});

	test('a rejection without a message still reads as an error', async () => {
		const read = vi.fn<(s: AbortSignal) => Promise<string>>().mockRejectedValue(new Error(''));
		const { result } = renderHook(() => useRequest(read));
		await waitFor(() => expect(result.current.pending).toBe(false));
		expect(result.current.error).toBeTruthy();
	});

	test('a non-Error rejection and a synchronous throw are reported, not swallowed', async () => {
		const rejects = vi.fn<(s: AbortSignal) => Promise<string>>().mockRejectedValue('nope');
		const a = renderHook(() => useRequest(rejects));
		await waitFor(() => expect(a.result.current.error).toBe('nope'));
		const throws = (() => {
			throw new Error('sync');
		}) as unknown as (s: AbortSignal) => Promise<string>;
		const b = renderHook(() => useRequest(throws));
		await waitFor(() => expect(b.result.current.error).toBe('sync'));
	});

	test('double-clicking retry lands one result, from the last attempt', async () => {
		const calls: Deferred<string>[] = [];
		const read = vi.fn((_s: AbortSignal) => {
			const d = deferred<string>();
			calls.push(d);
			return d.promise;
		});
		const { result } = renderHook(() => useRequest(read));
		await act(async () => calls[0]!.reject(new Error('down')));
		expect(result.current.error).toBe('down');

		act(() => {
			result.current.retry();
			result.current.retry();
		});
		const last = calls.at(-1)!;
		const signals = read.mock.calls.map(c => c[0]);
		expect(signals.slice(0, -1).every(s => s.aborted)).toBe(true);
		await act(async () => {
			for (const d of calls.slice(1, -1)) d.resolve('superseded');
			last.resolve('fresh');
		});
		expect(result.current.data).toBe('fresh');
		expect(result.current.error).toBeUndefined();
	});

	test('a response for the old key never overwrites the new key', async () => {
		const pendingByKey = new Map<string, Deferred<string>>();
		const readFor = (id: string) => (_s: AbortSignal) => {
			const d = deferred<string>();
			pendingByKey.set(id, d);
			return d.promise;
		};
		const reads = { a: readFor('a'), b: readFor('b') };
		const { result, rerender } = renderHook(({ id }: { id: 'a' | 'b' }) => useRequest(reads[id], { key: id }), {
			initialProps: { id: 'a' },
		});
		rerender({ id: 'b' });
		expect(result.current.data).toBeUndefined();
		expect(result.current.pending).toBe(true);
		await act(async () => {
			pendingByKey.get('b')!.resolve('B');
		});
		await act(async () => {
			pendingByKey.get('a')!.resolve('A');
		});
		expect(result.current.data).toBe('B');
	});

	test('the old key failing late does not paint an error over the new key', async () => {
		const pendingByKey = new Map<string, Deferred<string>>();
		const reads = {
			a: (_s: AbortSignal) => {
				const d = deferred<string>();
				pendingByKey.set('a', d);
				return d.promise;
			},
			b: (_s: AbortSignal) => {
				const d = deferred<string>();
				pendingByKey.set('b', d);
				return d.promise;
			},
		};
		const { result, rerender } = renderHook(({ id }: { id: 'a' | 'b' }) => useRequest(reads[id]), {
			initialProps: { id: 'a' },
		});
		rerender({ id: 'b' });
		await act(async () => pendingByKey.get('b')!.resolve('B'));
		await act(async () => pendingByKey.get('a')!.reject(new Error('late failure')));
		expect(result.current.data).toBe('B');
		expect(result.current.error).toBeUndefined();
	});

	test('the new key does not show the old key data while it loads', async () => {
		const reads = {
			a: vi.fn((_s: AbortSignal) => Promise.resolve('A')),
			b: vi.fn((_s: AbortSignal) => new Promise<string>(() => {})),
		};
		const { result, rerender } = renderHook(({ id }: { id: 'a' | 'b' }) => useRequest(reads[id]), {
			initialProps: { id: 'a' },
		});
		await waitFor(() => expect(result.current.data).toBe('A'));
		rerender({ id: 'b' });
		expect(result.current.data).toBeUndefined();
		expect(result.current.pending).toBe(true);
	});

	test('unmounting mid-request aborts it and updates nothing', async () => {
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		const d = deferred<string>();
		const read = vi.fn((_s: AbortSignal) => d.promise);
		const { unmount } = renderHook(() => useRequest(read));
		const signal = read.mock.calls[0]![0];
		unmount();
		expect(signal.aborted).toBe(true);
		await act(async () => d.reject(new DOMException('aborted', 'AbortError')));
		expect(errors).not.toHaveBeenCalled();
	});

	test('interval polling keeps going after an error and recovers', async () => {
		vi.useFakeTimers();
		const read = vi
			.fn<(s: AbortSignal) => Promise<number>>()
			.mockResolvedValueOnce(1)
			.mockRejectedValueOnce(new Error('blip'))
			.mockResolvedValueOnce(3);
		const { result } = renderHook(() => useRequest(read, { interval: 1000 }));
		await act(async () => {});
		expect(result.current.data).toBe(1);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1000);
		});
		expect(result.current.error).toBe('blip');
		expect(result.current.data).toBe(1);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1000);
		});
		expect(result.current.data).toBe(3);
		expect(result.current.error).toBeUndefined();
	});

	test('a slow poll is not stacked on by the next tick', async () => {
		vi.useFakeTimers();
		const d = deferred<number>();
		const read = vi.fn((_s: AbortSignal) => d.promise);
		const { unmount } = renderHook(() => useRequest(read, { interval: 100 }));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(550);
		});
		expect(read).toHaveBeenCalledTimes(1);
		unmount();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(500);
		});
		expect(read).toHaveBeenCalledTimes(1);
	});

	test('a revision bump refetches and keeps the shown data meanwhile', async () => {
		const d = deferred<string>();
		const read = vi
			.fn<(s: AbortSignal) => Promise<string>>()
			.mockResolvedValueOnce('v1')
			.mockReturnValueOnce(d.promise);
		const { result, rerender } = renderHook(({ revision }) => useRequest(read, { key: 'k', revision }), {
			initialProps: { revision: 0 },
		});
		await waitFor(() => expect(result.current.data).toBe('v1'));
		rerender({ revision: 1 });
		expect(read).toHaveBeenCalledTimes(2);
		expect(result.current.data).toBe('v1');
		expect(result.current.pending).toBe(true);
		await act(async () => d.resolve('v2'));
		expect(result.current.data).toBe('v2');
	});

	test('an inline read with a stable key is called once, not on every render', async () => {
		const calls = vi.fn();
		const { result, rerender } = renderHook(() =>
			useRequest(
				async () => {
					calls();
					return 'ok';
				},
				{ key: 'stable' },
			),
		);
		await waitFor(() => expect(result.current.data).toBe('ok'));
		rerender();
		rerender();
		expect(calls).toHaveBeenCalledTimes(1);
	});
});
