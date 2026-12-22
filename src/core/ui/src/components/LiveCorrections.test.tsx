import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { MemoryRouter, useNavigate } from 'react-router';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { api, type ActivityItemDTO, type Disk, type IdentityDetail, type WakeEvent } from '../api';
import { useStore } from '../store';
import { useDetailHistory } from '../hooks/useDetailHistory';
import { IdentityPanel } from './IdentityPanel';
import { IoAttribution } from './drives/IoAttribution';
import { useTimelineData } from './timeline/hooks/useTimelineData';
import { causeFromDatum, groupFromDatum, sessionFromDatum } from './timeline/lib/processSelection';
import { toTimelineBar } from '../store/timelineSlice';

const AT = 1_770_000_030;

const wake = (p: Partial<WakeEvent> = {}) =>
	({
		id: 42,
		pool: 'tank',
		woken_at: AT,
		disks: [{ disk_id: 1 }],
		attribution_updated: true,
		identity_id: 7,
		waker_process: 'app1',
		attribution_source: 'txg_writer',
		...p,
	}) as WakeEvent;

const flush = {
	type: 'wake',
	id: 90,
	source: 'txg',
	process_name: 'ZFS txg sync',
	identity_id: null,
	pool: 'tank',
	first_event_at: AT - 5,
	last_event_at: AT - 5,
	read_count: 0,
	write_count: 0,
	confidence: 'high',
	detail: 'txg 9',
	wake_event_ids: [42],
} as unknown as ActivityItemDTO;

const session = (p: object = {}) =>
	({
		type: 'session',
		id: 500,
		pool: 'tank',
		identity_id: 7,
		process_name: 'app1',
		dataset: 'tank/data',
		started_at: AT - 60,
		ended_at: AT + 60,
		active_seconds: 10,
		read_count: 0,
		write_count: 3,
		open: 0,
		woke_disk: 1,
		wake_event_ids: [42],
		wake_evidence: [{ source: 'txg_writer', confidence: 'high', detail: 'txg 9' }],
		...p,
	}) as unknown as ActivityItemDTO;

const identity = (id: number) =>
	({
		identity: { id, process: `app${id - 6}`, raw_process: `app${id - 6}`, command_line: '/bin/app' },
		audit: [],
		activity: { sessions: 1, wakes: 1, reads: 0, writes: 1, pools: ['tank'] },
		program: null,
		stale_cause: null,
	}) as unknown as IdentityDetail;

const send = (w: WakeEvent) => act(() => useStore.getState().setLatestWakeEvent(w));
const settle = () => act(() => vi.advanceTimersByTimeAsync(200));

let back = () => {};
function Harness() {
	useDetailHistory();
	const navigate = useNavigate();
	useEffect(() => {
		back = () => navigate(-1);
	});
	return <IdentityPanel />;
}

const openFlush = () => act(async () => useStore.getState().openCause(causeFromDatum(toTimelineBar(flush))!));
const openSession = () => {
	const bar = toTimelineBar(session());
	return act(async () => useStore.getState().openIdentity(7, { session: sessionFromDatum(bar) ?? undefined }));
};
const title = () => document.querySelector('.sw-drawer-name')?.textContent;

beforeEach(() => {
	vi.useFakeTimers();
	useStore.setState({ latestWakeEvent: null, selectedDetail: null, activityByPool: {} });
	vi.spyOn(api, 'getCauseGuidance').mockResolvedValue({ guidance: null });
	vi.spyOn(api, 'getIdentity').mockImplementation(async id => identity(id));
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('drawer', () => {
	const show = () =>
		render(
			<MemoryRouter>
				<Harness />
			</MemoryRouter>,
		);

	test('a flush that became part of an app session shows that session, in the same history step', async () => {
		const activity = vi.spyOn(api, 'getActivity').mockResolvedValue([session()]);
		show();
		await openFlush();
		expect(title()).toBe('ZFS txg sync');

		send(wake());
		await settle();

		expect(activity).toHaveBeenCalledTimes(1);
		expect(activity.mock.calls[0]![0]).toEqual({ pool: 'tank', from: AT - 305, to: AT + 295 });
		expect(title()).toBe('app1');
		expect(screen.getByTestId('event-woke')).toHaveTextContent('Yes');
		// One Back closes the panel; the superseded flush is not a step behind it.
		await act(async () => back());
		expect(useStore.getState().selectedDetail).toBeNull();
	});

	test('a correction re-reads several processes opened under one name', async () => {
		const pair = (woke: number) => [
			session({ woke_disk: woke }),
			session({ id: 501, identity_id: 8, woke_disk: 0, wake_event_ids: [] }),
		];
		vi.spyOn(api, 'getActivity').mockResolvedValue(pair(0));
		show();
		await act(async () => useStore.getState().openGroup(groupFromDatum(pair(1).map(toTimelineBar))!));
		expect(screen.getByTestId('event-woke')).toHaveTextContent('Yes');

		send(wake());
		await settle();

		expect(title()).toBe('app1');
		expect(screen.getByTestId('event-woke')).toHaveTextContent('No');
	});

	test('a second correction of the same wake updates the selection again', async () => {
		const activity = vi
			.spyOn(api, 'getActivity')
			.mockResolvedValueOnce([session()])
			.mockResolvedValueOnce([
				session({ woke_disk: 0, wake_evidence: [], wake_event_ids: [] }),
				session({ id: 501, identity_id: 8, process_name: 'app2' }),
			]);
		show();
		await openFlush();
		send(wake());
		await settle();

		send(wake({ identity_id: 8, waker_process: 'app2' }));
		await settle();

		expect(activity).toHaveBeenCalledTimes(2);
		// The open session still exists; it just no longer woke the drive.
		expect(title()).toBe('app1');
		expect(screen.getByTestId('event-woke')).toHaveTextContent('No');
	});

	test('a wake bar follows its wake ID to the process now named for it', async () => {
		const bar = { ...flush, source: 'txg_writer', identity_id: 7, process_name: 'app1' } as ActivityItemDTO;
		vi.spyOn(api, 'getActivity').mockResolvedValue([
			{ ...bar, id: 91, identity_id: 8, process_name: 'app2' } as ActivityItemDTO,
		]);
		show();
		const opened = sessionFromDatum(toTimelineBar(bar)) ?? undefined;
		await act(async () => useStore.getState().openIdentity(7, { session: opened }));

		send(wake({ identity_id: 8 }));
		await settle();

		expect(title()).toBe('app2');
	});

	test('a selection is retired rather than matched to another wake by the same process', async () => {
		vi.spyOn(api, 'getActivity').mockResolvedValue([session({ wake_event_ids: [43] })]);
		show();
		await openFlush();
		send(wake());
		await settle();

		expect(title()).toBe('Cause updated');
		expect(screen.getByTestId('detail-superseded')).toBeInTheDocument();
		expect(screen.queryByTestId('cause-note')).not.toBeInTheDocument();
	});

	test('an unchanged selection stays open but a failed refresh hides superseded evidence', async () => {
		vi.spyOn(api, 'getActivity').mockResolvedValueOnce([session()]).mockRejectedValueOnce(new Error('offline'));
		show();
		await openSession();
		const before = useStore.getState().selectedDetail;

		send(wake());
		await settle();
		expect(useStore.getState().selectedDetail).toBe(before);
		send(wake());
		await settle();

		expect(screen.getByTestId('detail-superseded')).toBeInTheDocument();
	});

	test('a nearby run by the same process cannot replace a missing cluster member', async () => {
		const run = (id: number) => session({ id, woke_disk: 0, wake_event_ids: [], wake_evidence: [] });
		vi.spyOn(api, 'getActivity').mockResolvedValue([session(), run(502)]);
		show();
		const cluster = sessionFromDatum([session(), run(501)].map(toTimelineBar))!;
		await act(async () => useStore.getState().openIdentity(7, { session: cluster }));
		send(wake());
		await settle();
		expect(screen.getByTestId('detail-superseded')).toBeInTheDocument();
	});

	const quiet = { woke_disk: 0, wake_event_ids: [], wake_evidence: [] };
	const refresh = (...items: ActivityItemDTO[]) =>
		act(async () => useStore.setState({ activityByPool: { tank: items.map(toTimelineBar) } }));
	const openBars = (...items: ActivityItemDTO[]) =>
		act(async () =>
			useStore.getState().openIdentity(7, { session: sessionFromDatum(items.map(toTimelineBar)) ?? undefined }),
		);
	const shownSession = () => {
		const sel = useStore.getState().selectedDetail;
		return sel?.kind === 'identity' ? sel.session : undefined;
	};

	test('the drawer says only Resolving… until a wake check settles, even after closure', async () => {
		show();
		await openBars(session({ ...quiet, open: 1, wake_pending: 'power' }));
		expect(screen.getByTestId('event-woke')).toHaveTextContent('Resolving…');
		expect(screen.queryByTestId('event-reason')).not.toBeInTheDocument();
		await refresh(session({ ...quiet, open: 0, wake_pending: 'evidence' }));
		expect(screen.getByTestId('event-woke')).toHaveTextContent('Resolving…');
		expect(screen.getByText('ended')).toBeInTheDocument();
		expect(api.getIdentity).toHaveBeenLastCalledWith(7);
		await refresh(session());
		expect(screen.getByTestId('event-woke')).toHaveTextContent('Yes');
	});

	test('an open session follows timeline refreshes until it closes', async () => {
		show();
		await openBars(session({ ...quiet, open: 1, ended_at: AT, wake_pending: 'power' }));
		expect(screen.getByTestId('event-woke')).toHaveTextContent('Resolving…');
		expect(screen.getByTestId('event-stats')).toHaveTextContent('1mduration');
		expect(api.getIdentity).toHaveBeenLastCalledWith(7);

		await refresh(session({ ...quiet, open: 1, ended_at: AT + 60, write_count: 9 }));
		expect(screen.getByTestId('event-woke')).toHaveTextContent('Resolving…');
		expect(screen.getByTestId('event-stats')).toHaveTextContent('2mduration');
		expect(screen.getByTestId('event-stats')).toHaveTextContent('9');
		expect(screen.getByText('last activity')).toBeInTheDocument();

		await refresh();
		expect(shownSession()).toMatchObject({ open: true, writeCount: 9 });

		await refresh(session({ ...quiet, ended_at: AT + 60, write_count: 9 }));
		expect(screen.getByText('ended')).toBeInTheDocument();
		expect(api.getIdentity).toHaveBeenLastCalledWith(7, 500);
		await act(async () => back());
		expect(useStore.getState().selectedDetail).toBeNull();
	});

	test('a merged bar with an open session refreshes only its own sessions', async () => {
		const first = session({ ...quiet, ended_at: AT - 30 });
		const growing = (at: number) => session({ ...quiet, id: 501, started_at: AT - 20, ended_at: at, open: 1 });
		show();
		await openBars(first, growing(AT));
		await refresh(first, growing(AT + 60), session({ ...quiet, id: 502, started_at: AT + 90, ended_at: AT + 95 }));
		expect(shownSession()).toMatchObject({ count: 2, open: true, endedAt: (AT + 60) * 1000 });
	});

	test('the open process is re-read even when its event and id are unchanged', async () => {
		vi.spyOn(api, 'getActivity').mockResolvedValue([session()]);
		show();
		await openSession();
		send(wake());
		await settle();

		expect(api.getIdentity).toHaveBeenCalledTimes(2);
		expect(title()).toBe('app1');
	});

	test('a selection opened during the debounce is not corrected for the previous one', async () => {
		const activity = vi.spyOn(api, 'getActivity').mockResolvedValue([]);
		show();
		await openFlush();
		send(wake());
		const other = causeFromDatum(toTimelineBar({ ...flush, wake_event_ids: [43] } as unknown as ActivityItemDTO))!;
		await act(async () => useStore.getState().openCause(other));
		await settle();

		expect(activity).not.toHaveBeenCalled();
		expect(title()).toBe('ZFS txg sync');
	});

	test('corrections for other wakes read nothing', async () => {
		const activity = vi.spyOn(api, 'getActivity').mockResolvedValue([]);
		show();
		await openFlush();
		send(wake({ id: 43 }));
		send(wake({ id: 44, pool: 'pool2' }));
		await settle();

		expect(activity).not.toHaveBeenCalled();
	});

	test('an answer for an older correction or a closed selection is dropped', async () => {
		const answers: ((items: ActivityItemDTO[]) => void)[] = [];
		vi.spyOn(api, 'getActivity').mockImplementation(() => new Promise(resolve => answers.push(resolve)));
		show();
		await openFlush();
		send(wake());
		await settle();
		send(wake());
		await settle();

		await act(async () => answers[1]!([session()]));
		await act(async () => answers[0]!([]));
		expect(title()).toBe('app1');

		send(wake());
		await settle();
		fireEvent.click(screen.getByRole('button', { name: 'Close' }));
		await act(async () => answers[2]!([]));
		expect(useStore.getState().selectedDetail).toBeNull();
	});
});

describe('range views', () => {
	test('drive I/O re-reads on each correction of the same wake and keeps its rows', async () => {
		const io = vi.spyOn(api, 'getDriveIo').mockResolvedValue({ processes: [], edges: [] } as never);
		render(
			<MemoryRouter>
				<IoAttribution diskId={1} range="day" nowSec={AT + 30} />
			</MemoryRouter>,
		);
		await settle();

		for (let n = 2; n <= 3; n++) {
			send(wake());
			await act(() => vi.advanceTimersByTimeAsync(200));
			expect(io).toHaveBeenCalledTimes(n);
			expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
		}
		send(wake({ woken_at: AT - 2 * 86_400 }));
		send(wake({ disks: [{ disk_id: 2 }] as WakeEvent['disks'] }));
		await settle();
		expect(io).toHaveBeenCalledTimes(3);
	});

	test('the Timeline reloads once per burst, only for a wake inside its window', async () => {
		const load = vi.fn(async () => {});
		useStore.setState({
			loadTimelineWindow: load,
			views: {
				g: {
					start: (AT - 3600) * 1000,
					end: (AT + 3600) * 1000,
					preset: null,
					hoverTime: null,
					hoverOrigin: null,
					follow: false,
				},
			},
		});
		const drives = [{ id: 1, device: '/dev/sda', serial: 'SERIAL123', pool: 'tank' }] as Disk[];
		renderHook(() => useTimelineData(drives, 'g'));
		await settle();
		expect(load).toHaveBeenCalledTimes(1);

		for (let n = 2; n <= 3; n++) {
			send(wake());
			send(wake());
			await settle();
			await settle();
			expect(load).toHaveBeenCalledTimes(n);
		}
		send(wake({ woken_at: AT - 86_400 }));
		send(wake({ pool: 'pool2' }));
		await settle();
		await settle();
		expect(load).toHaveBeenCalledTimes(3);
	});
});
