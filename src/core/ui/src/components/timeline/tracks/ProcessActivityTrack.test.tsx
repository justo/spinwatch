import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type {
	TimelineBar,
	TimelineCauseEvent,
	TimelineMaintenanceEvent,
	TimelineProcessEvent,
} from '@spinwatch/shared';
import { makeScale } from '../lib/timeWindow';
import { ProcessActivityTrack, processTrackHeight, PROCESS_LANE_H, PROCESS_LANE_GAP } from './ProcessActivityTrack';
import { MAX_PROCESS_LANES } from '../lib/processLayout';
import { groupFromDatum } from '../lib/processSelection';
import { TimelineInteractionProvider } from '../hooks/useTimelineInteractions';
import { useStore } from '../../../store';

beforeEach(() => {
	useStore.getState().closeIdentity();
});

const win = { start: 0, end: 100 };
const scale = makeScale(win, 100);

const ev = (
	id: number,
	startedAt: number,
	endedAt: number,
	over: Partial<TimelineProcessEvent> = {},
): TimelineProcessEvent => ({
	id,
	pool: 'tank',
	process: 'rsync',
	rawProcess: null,
	knownCause: null,
	identityId: null,
	containerName: null,
	containerImage: null,
	composeProject: null,
	composeService: null,
	dataset: null,
	startedAt,
	endedAt,
	activeSeconds: 0,
	readCount: 3,
	writeCount: 1,
	open: false,
	...over,
});

const txg = (id: number, at: number): TimelineCauseEvent => ({
	kind: 'cause',
	id,
	pool: 'tank',
	source: 'txg',
	name: 'ZFS txg sync',
	detail: `txg ${id} · 4 KiB flushed`,
	confidence: 'high',
	startedAt: at,
	endedAt: at,
	open: false,
	wokeDisk: true,
});

const renderTrack = (data: TimelineBar[], onEmit = vi.fn()) =>
	render(
		<TimelineInteractionProvider onEmit={onEmit}>
			<ProcessActivityTrack data={data} scale={scale} window={win} now={100} panelId="sda" trackId="process" />
		</TimelineInteractionProvider>,
	);

describe('ProcessActivityTrack', () => {
	it('renders one bar per session', () => {
		const { container } = renderTrack([ev(1, 0, 40), ev(2, 60, 90)]);
		expect(container.querySelectorAll('[data-testid="process-bar"]')).toHaveLength(2);
	});

	it('keeps the visible start and duration independent of the padded pointer target', () => {
		renderTrack([ev(1, 10, 11), ev(2, 40, 52)]);
		const [dot, pill] = screen.getAllByTestId('process-bar');
		expect(dot.style.left).toBe('10px');
		expect(dot.style.width).toBe('10px');
		expect(pill.style.left).toBe('40px');
		expect(pill.style.width).toBe('12px');
		for (const bar of [dot, pill]) {
			const target = bar.firstElementChild as HTMLElement;
			const width = parseFloat(bar.style.width) - parseFloat(target.style.left) - parseFloat(target.style.right);
			expect(width).toBeGreaterThanOrEqual(PROCESS_LANE_H);
		}
	});

	it('shows the display name and the captured comm together', () => {
		// The user sees `middlewared` on the timeline but `asyncio_loop` in `ps` —
		// the tooltip has to reconcile the two.
		const { container } = renderTrack([ev(1, 0, 40, { process: 'middlewared', rawProcess: 'asyncio_loop' })]);
		const bar = container.querySelector('[data-testid="process-bar"]')!;
		fireEvent.pointerEnter(bar, { pointerType: 'mouse' });
		expect(screen.getByTestId('process-tooltip')).toHaveTextContent('middlewared (asyncio_loop)');
	});

	it('omits the comm when the knowledge base did not rename anything', () => {
		const { container } = renderTrack([ev(1, 0, 40, { process: 'smbd' })]);
		const bar = container.querySelector('[data-testid="process-bar"]')!;
		fireEvent.pointerEnter(bar, { pointerType: 'mouse' });
		expect(screen.getByTestId('process-tooltip')).not.toHaveTextContent('(');
	});

	it('shows both names in a cluster tooltip too', () => {
		// The dense case from the original report: several sessions merged into one
		// bar, listed by name with a count.
		const { container } = renderTrack([
			ev(1, 0, 4, { process: 'middlewared', rawProcess: 'asyncio_loop' }),
			ev(2, 5, 9, { process: 'middlewared', rawProcess: 'asyncio_loop' }),
		]);
		const bar = container.querySelector('[data-testid="process-bar"]')!;
		fireEvent.pointerEnter(bar, { pointerType: 'mouse' });
		const tip = screen.getByTestId('process-tooltip');
		expect(tip).toHaveTextContent('2 sessions');
		expect(tip).toHaveTextContent('middlewared (asyncio_loop)');
	});

	it('lists each run in a maintenance cluster', () => {
		const run = (id: number, at: number, operation: string): TimelineMaintenanceEvent => ({
			kind: 'maintenance',
			id,
			pool: 'tank',
			operation,
			startedAt: at,
			endedAt: at + 4,
			open: false,
		});
		const { container } = renderTrack([run(1, 0, 'scrub'), run(2, 5, 'resilver')]);
		const bar = container.querySelector('[data-testid="process-bar"]')!;
		fireEvent.pointerEnter(bar, { pointerType: 'mouse' });
		const tip = screen.getByTestId('process-tooltip');
		expect(tip).toHaveTextContent('2 runs');
		expect(screen.getAllByTestId('maintenance-run').map(r => r.textContent)).toEqual([
			expect.stringContaining('ZFS scrub'),
			expect.stringContaining('ZFS resilver'),
		]);
	});

	it('marks a live session open and a finished one closed', () => {
		const { container } = renderTrack([ev(1, 0, 40), ev(2, 60, 80, { open: true })]);
		const bars = [...container.querySelectorAll<HTMLElement>('[data-testid="process-bar"]')];
		expect(bars.map(b => b.dataset.open !== undefined)).toEqual([false, true]);
	});

	it('reads as resolving until the session and its wake check are both done, and keeps a confirmed wake orange', () => {
		const track = (props: Partial<TimelineProcessEvent>) => (
			<ProcessActivityTrack
				data={[ev(1, 20, 20, props)]}
				scale={scale}
				window={win}
				now={90}
				panelId="sda"
				trackId="process"
			/>
		);
		const { rerender } = render(track({ open: true, wakePending: 'power' }));
		const bar = screen.getByTestId('process-bar');
		fireEvent.pointerEnter(bar, { pointerType: 'mouse' });
		expect(bar.dataset.tier).toBe('pending');
		expect(bar).toHaveAttribute('aria-label', expect.stringContaining('resolving…'));
		expect(bar.style.backgroundColor).toBe('var(--tier-pending)');
		expect(bar.dataset.unresolved).toBe('');
		expect(screen.getByTestId('process-tooltip')).toHaveTextContent('RESOLVING…');
		rerender(track({ open: true }));
		expect(bar.dataset.tier).toBe('process');
		expect(screen.getByTestId('process-tooltip')).toHaveTextContent('RESOLVING…');
		rerender(track({ open: true, wokeDisk: true, wakePending: 'power' }));
		expect(bar.dataset.tier).toBe('wake');
		expect(bar.dataset.unresolved).toBe('');
		rerender(track({ open: false, wokeDisk: true }));
		expect(bar.dataset.tier).toBe('wake');
		expect(bar.dataset.unresolved).toBeUndefined();
		expect(bar).not.toHaveAttribute('aria-label', expect.stringContaining('resolving'));
		expect(bar.style.width).toBe('10px');
		expect(screen.getByTestId('process-tooltip')).not.toHaveTextContent(/session|resolving/i);
	});

	it('draws an open session through its last I/O and extends it only on new data', () => {
		const track = (data: TimelineBar[], now: number) => (
			<ProcessActivityTrack data={data} scale={scale} window={win} now={now} panelId="sda" trackId="process" />
		);
		const brief = [ev(1, 20, 21, { open: true })];
		const { rerender } = render(track(brief, 30));
		const bar = screen.getByTestId('process-bar');
		fireEvent.pointerEnter(bar, { pointerType: 'mouse' });
		const before = screen.getByTestId('process-tooltip').textContent;
		expect(before).not.toMatch(/now|live/);

		rerender(track(brief, 90));
		expect(bar.style.width).toBe('10px');
		expect(screen.getByTestId('process-tooltip').textContent).toBe(before);

		rerender(track([ev(1, 20, 60, { open: true, process: 'restic' })], 90));
		expect(screen.getByTestId('process-bar').style.width).toBe('40px');
		expect(screen.getByTestId('process-tooltip')).toHaveTextContent('restic');
	});

	it('still runs open maintenance through now', () => {
		renderTrack([
			{ kind: 'maintenance', id: 1, pool: 'tank', operation: 'scrub', startedAt: 20, endedAt: null, open: true },
		]);
		const bar = screen.getByTestId('process-bar');
		expect(bar.style.width).toBe('80px');
		fireEvent.pointerEnter(bar, { pointerType: 'mouse' });
		expect(screen.getByTestId('process-tooltip')).toHaveTextContent(/now.*live/);
	});

	describe('a wake cause with no process', () => {
		it('draws a txg flush as a waking bar named for the cause', () => {
			const { container } = renderTrack([txg(1, 50)]);
			const bar = container.querySelector<HTMLElement>('[data-testid="process-bar"]')!;
			expect(bar.dataset.cause).toBe('txg');
			expect(bar.dataset.tier).toBe('wake');
			expect(bar.dataset.process).toBeUndefined();
			fireEvent.pointerEnter(bar, { pointerType: 'mouse' });
			const tip = screen.getByTestId('process-tooltip');
			expect(tip).toHaveTextContent('WOKE DISK');
			expect(tip).toHaveTextContent('ZFS txg sync');
			expect(screen.getByTestId('cause-detail')).toHaveTextContent('txg 1 · 4 KiB flushed');
		});

		it('clusters with a session it would overlap, named for both', () => {
			const { container } = renderTrack([ev(1, 0, 40), txg(1, 41)]);
			const bar = container.querySelector('[data-testid="process-bar"]')!;
			expect(container.querySelectorAll('[data-testid="process-bar"]')).toHaveLength(1);
			fireEvent.pointerEnter(bar, { pointerType: 'mouse' });
			expect(screen.getByTestId('process-tooltip')).toHaveTextContent('2 items');
		});

		it('counts a cluster of them as wakes', () => {
			const { container } = renderTrack([txg(1, 50), txg(2, 51)]);
			fireEvent.pointerEnter(container.querySelector('[data-testid="process-bar"]')!, { pointerType: 'mouse' });
			expect(screen.getByTestId('process-tooltip')).toHaveTextContent('2 wakes');
		});

		it('hands its cause to the click', () => {
			const onEmit = vi.fn();
			const { container } = renderTrack([txg(1, 50)], onEmit);
			fireEvent.click(container.querySelector('[data-testid="process-bar"]')!);
			expect(onEmit).toHaveBeenCalledWith(
				expect.objectContaining({ datum: expect.objectContaining({ kind: 'cause' }) }),
			);
		});
	});

	describe('the session that woke the pool', () => {
		it('puts that bar in the wake tier and leaves the rest as plain processes', () => {
			const { container } = renderTrack([ev(1, 0, 40, { wokeDisk: true }), ev(2, 60, 90)]);
			const bars = [...container.querySelectorAll<HTMLElement>('[data-testid="process-bar"]')];
			expect(bars.map(b => b.dataset.tier)).toEqual(['wake', 'process']);
			expect(bars.map(b => b.hasAttribute('data-woke'))).toEqual([true, false]);
		});

		it('keeps a live waking session in the wake tier', () => {
			const { container } = renderTrack([ev(1, 60, 80, { open: true, wokeDisk: true })]);
			const bar = container.querySelector<HTMLElement>('[data-testid="process-bar"]')!;
			expect(bar.dataset.tier).toBe('wake');
			expect(bar.dataset.open).toBe('');
		});

		it('heads its tooltip WOKE DISK', () => {
			const { container } = renderTrack([ev(1, 0, 40, { wokeDisk: true })]);
			fireEvent.pointerEnter(container.querySelector('[data-testid="process-bar"]')!, { pointerType: 'mouse' });
			expect(screen.getByTestId('process-tooltip')).toHaveTextContent('WOKE DISK');
		});

		it('leaves the header off a tooltip for a session that woke nothing', () => {
			const { container } = renderTrack([ev(1, 0, 40)]);
			fireEvent.pointerEnter(container.querySelector('[data-testid="process-bar"]')!, { pointerType: 'mouse' });
			expect(screen.queryByTestId('woke-disk-header')).toBeNull();
		});

		// A cluster is one painted bar standing in for several sessions: if any of
		// them did the waking, the bar has to say so — there is no other mark left.
		it('carries the colour and the header into a cluster containing one', () => {
			const { container } = renderTrack([ev(1, 10, 11), ev(2, 12, 13, { wokeDisk: true })]);
			const bar = container.querySelector('[data-testid="process-bar"]') as HTMLElement;
			expect(bar.getAttribute('data-cluster')).toBe('2');
			expect(bar.dataset.tier).toBe('wake');
			fireEvent.pointerEnter(bar, { pointerType: 'mouse' });
			expect(screen.getByTestId('process-tooltip')).toHaveTextContent('WOKE DISK');
		});

		it('marks only the waker inside a mixed cluster, and names it', () => {
			const { container } = renderTrack([
				ev(1, 10, 11, { process: 'zsh' }),
				ev(2, 12, 13, { process: 'sshd', wokeDisk: true }),
			]);
			const bar = container.querySelector('[data-testid="process-bar"]') as HTMLElement;
			expect(bar.querySelectorAll('[data-testid="wake-mark"]')).toHaveLength(1);
			expect(bar.style.backgroundColor).toBe('var(--accent-dim)');
			fireEvent.pointerEnter(bar, { pointerType: 'mouse' });
			const rows = screen.getByTestId('process-tooltip').querySelectorAll('[data-woke]');
			expect([...rows].map(r => r.textContent)).toEqual(['sshdwoke×1']);
		});
	});

	describe('a session started by a scheduled task (#236)', () => {
		const scheduled = {
			kind: 'cloudsync',
			taskId: 5,
			name: 'Offsite nightly',
			schedule: 'daily 02:30',
			firedAt: 0,
		};

		it('puts it in the scheduled tier with a clock before the name', () => {
			const { container } = renderTrack([ev(1, 0, 40, { process: 'rclone', scheduled })]);
			const bar = container.querySelector<HTMLElement>('[data-testid="process-bar"]')!;
			expect(bar.dataset.scheduled).toBe('');
			expect(bar.dataset.tier).toBe('scheduled');
			expect(bar.querySelector('[data-testid="clock-icon"]')).not.toBeNull();
			expect(bar.getAttribute('aria-label')).toContain('Scheduled: Offsite nightly (daily 02:30)');
		});

		it('names the task and its schedule in the tooltip', () => {
			const { container } = renderTrack([ev(1, 0, 40, { process: 'rclone', scheduled })]);
			fireEvent.pointerEnter(container.querySelector('[data-testid="process-bar"]')!, { pointerType: 'mouse' });
			const tip = screen.getByTestId('process-tooltip');
			expect(tip.querySelector('[data-testid="clock-icon"]')).not.toBeNull();
			expect(screen.getByTestId('scheduled-task')).toHaveTextContent('Offsite nightly · daily 02:30');
		});

		it('keeps both facts on a scheduled bar that spun the pool up', () => {
			const { container } = renderTrack([ev(1, 0, 40, { scheduled, wokeDisk: true })]);
			const bar = container.querySelector<HTMLElement>('[data-testid="process-bar"]')!;
			expect(bar.dataset.tier).toBe('scheduled');
			expect(bar.dataset.woke).toBe('');
			fireEvent.pointerEnter(bar, { pointerType: 'mouse' });
			expect(screen.getByTestId('woke-disk-header')).toBeInTheDocument();
		});

		it('leaves a cluster with an unscheduled session in it on the accent ramp', () => {
			const { container } = renderTrack([ev(1, 0, 4, { scheduled }), ev(2, 5, 9)]);
			const bar = container.querySelector<HTMLElement>('[data-testid="process-bar"]')!;
			expect(bar.dataset.scheduled).toBeUndefined();
		});

		it('leaves an unscheduled session exactly as it was', () => {
			const { container } = renderTrack([ev(1, 0, 40)]);
			const bar = container.querySelector<HTMLElement>('[data-testid="process-bar"]')!;
			expect(bar.dataset.scheduled).toBeUndefined();
			expect(bar.querySelector('[data-testid="clock-icon"]')).toBeNull();
		});
	});

	it('opens a bar-anchored tooltip on hover and closes it on leave', () => {
		const { container } = renderTrack([ev(1, 0, 40, { containerName: 'pool2-app' })]);
		const bar = container.querySelector('[data-testid="process-bar"]')!;
		fireEvent.pointerEnter(bar, { pointerType: 'mouse' });
		expect(screen.getByTestId('process-tooltip')).toHaveTextContent('pool2-app');
		fireEvent.pointerLeave(bar, { pointerType: 'mouse' });
		expect(screen.queryByTestId('process-tooltip')).toBeNull();
	});

	// Touch has no enter/leave pair, so a tap previews and a second tap opens.
	it('previews on a touch tap and opens on the second', () => {
		const onEmit = vi.fn();
		const { container } = renderTrack([ev(1, 0, 40, { containerName: 'pool2-app' })], onEmit);
		const bar = container.querySelector('[data-testid="process-bar"]')!;
		const tap = () => {
			fireEvent.pointerDown(bar, { pointerType: 'touch' });
			fireEvent.click(bar);
		};
		tap();
		expect(screen.getByTestId('process-tooltip')).toHaveTextContent('pool2-app');
		expect(onEmit).not.toHaveBeenCalled();
		tap();
		expect(onEmit).toHaveBeenCalledTimes(1);
		expect(screen.queryByTestId('process-tooltip')).toBeNull();
	});

	it('closes when a bar on another track is tapped', () => {
		const first = renderTrack([ev(1, 0, 40, { containerName: 'pool2-app' })]);
		const second = renderTrack([ev(2, 0, 40, { containerName: 'tank-app' })]);
		for (const { container } of [first, second]) {
			const bar = container.querySelector('[data-testid="process-bar"]')!;
			fireEvent.pointerDown(bar, { pointerType: 'touch' });
			fireEvent.click(bar);
		}
		expect(screen.getByTestId('process-tooltip')).toHaveTextContent('tank-app');
	});

	// A swipe starts with a press; the tooltip must wait for the tap.
	it('shows nothing on a touch press alone', () => {
		const { container } = renderTrack([ev(1, 0, 40)]);
		fireEvent.pointerDown(container.querySelector('[data-testid="process-bar"]')!, { pointerType: 'touch' });
		expect(screen.queryByTestId('process-tooltip')).toBeNull();
	});

	it('merges pixel-adjacent sessions into a counted cluster', () => {
		// Three sub-pixel sessions inside one MIN_BAR_PX dot's worth of track.
		const { container } = renderTrack([ev(1, 10, 11), ev(2, 12, 13), ev(3, 14, 15)]);
		const bars = container.querySelectorAll('[data-testid="process-bar"]');
		expect(bars).toHaveLength(1);
		expect(bars[0].getAttribute('data-cluster')).toBe('3');
	});

	it('summarizes the cluster in its tooltip', () => {
		const { container } = renderTrack([ev(1, 10, 11, { process: 'smbd' }), ev(2, 12, 13, { process: 'smbd' })]);
		fireEvent.pointerEnter(container.querySelector('[data-testid="process-bar"]')!, { pointerType: 'mouse' });
		const tip = screen.getByTestId('process-tooltip');
		expect(tip).toHaveTextContent('2 sessions');
		expect(tip).toHaveTextContent('smbd');
	});

	describe('a merged bar’s tooltip', () => {
		const names = ['smbd', 'rsync', 'restic', 'nfsd', 'rclone', 'postgres'];
		const merged = () => names.map((process, i) => ev(i + 1, 10 + i * 2, 11 + i * 2, { process, identityId: i + 1 }));
		const open = (data: TimelineBar[], onEmit = vi.fn()) => {
			renderTrack(data, onEmit);
			const bar = screen.getByTestId('process-bar');
			fireEvent.pointerEnter(bar, { pointerType: 'mouse' });
			return { bar, tip: screen.getByTestId('process-tooltip'), onEmit };
		};

		it('stays open while the cursor is in it, and closes once it leaves', () => {
			const { bar, tip } = open(merged());
			fireEvent.pointerLeave(bar, { pointerType: 'mouse', relatedTarget: tip });
			expect(screen.getByTestId('process-tooltip')).toBe(tip);
			fireEvent.pointerLeave(tip, { pointerType: 'mouse', relatedTarget: document.body });
			expect(screen.queryByTestId('process-tooltip')).toBeNull();
		});

		it('closes when the cursor leaves the page', () => {
			const { bar, tip } = open(merged());
			// Browsers reject the `window` React passes here; happy-dom does not.
			vi.spyOn(tip, 'contains').mockImplementation(to => {
				if (to !== null && !(to instanceof Node)) throw new TypeError('not of type Node');
				return false;
			});
			fireEvent.pointerLeave(bar, { pointerType: 'mouse', relatedTarget: null });
			expect(screen.queryByTestId('process-tooltip')).toBeNull();
		});

		it('opens a row’s own sessions and closes', () => {
			const { tip, onEmit } = open([...merged(), ev(9, 22, 23, { process: 'smbd', identityId: 1 })]);
			fireEvent.pointerDown(tip, { pointerType: 'mouse' });
			fireEvent.click(screen.getByRole('button', { name: /smbd/ }));
			expect(onEmit).toHaveBeenCalledTimes(1);
			expect(onEmit.mock.calls[0][0].datum.map((s: TimelineProcessEvent) => s.id)).toEqual([1, 9]);
			expect(screen.queryByTestId('process-tooltip')).toBeNull();
		});

		it('lists the rest from “+N more”', () => {
			open(merged());
			expect(screen.getAllByRole('button')).toHaveLength(5);
			fireEvent.click(screen.getByRole('button', { name: '+2 more' }));
			expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual([...names].sort().map(n => `${n}×1`));
		});

		it('leaves a row with nothing to open inert', () => {
			open([ev(1, 10, 11, { process: 'smbd' }), ev(2, 12, 13, { process: 'rsync', identityId: 2 })]);
			expect(screen.getByRole('button', { name: /smbd/ })).toBeDisabled();
			expect(screen.getByRole('button', { name: /rsync/ })).toBeEnabled();
		});

		it('closes on Escape', () => {
			open(merged());
			fireEvent.keyDown(document, { key: 'Escape' });
			expect(screen.queryByTestId('process-tooltip')).toBeNull();
		});
	});

	it('emits an app-level event on click', () => {
		const onEmit = vi.fn();
		const { container } = renderTrack([ev(7, 0, 40)], onEmit);
		fireEvent.click(container.querySelector('[data-testid="process-bar"]')!);
		expect(onEmit).toHaveBeenCalledWith({
			trackId: 'process',
			panelId: 'sda',
			kind: 'click',
			datum: expect.objectContaining({ id: 7 }),
		});
	});

	// Selection is by identity, not by bar (#171): opening the panel lights up
	// every run of that process in the window at once, which reads as "here is
	// everywhere this thing touched the pool".
	describe('selection', () => {
		it('marks every bar sharing the selected identity', () => {
			useStore.getState().openIdentity(7);
			const { container } = renderTrack([
				ev(1, 0, 20, { identityId: 7 }),
				ev(2, 40, 60, { identityId: 7 }),
				ev(3, 70, 90, { identityId: 8 }),
			]);

			const bars = [...container.querySelectorAll('[data-testid="process-bar"]')] as HTMLElement[];
			expect(bars.map(b => b.hasAttribute('data-selected'))).toEqual([true, true, false]);
		});

		it('marks nothing when no identity is selected', () => {
			const { container } = renderTrack([ev(1, 0, 20, { identityId: 7 })]);
			const bar = container.querySelector('[data-testid="process-bar"]') as HTMLElement;
			expect(bar.hasAttribute('data-selected')).toBe(false);
		});

		it('never marks an identity-less bar, whatever is selected', () => {
			// A null identityId must not collide with "nothing selected" and light
			// up every pre-#78 session at once.
			useStore.getState().openIdentity(7);
			const { container } = renderTrack([ev(1, 0, 20, { identityId: null })]);
			const bar = container.querySelector('[data-testid="process-bar"]') as HTMLElement;
			expect(bar.hasAttribute('data-selected')).toBe(false);
		});

		it('marks a cluster whose sessions all share the selected identity', () => {
			useStore.getState().openIdentity(7);
			const { container } = renderTrack([ev(1, 10, 11, { identityId: 7 }), ev(2, 12, 13, { identityId: 7 })]);
			const bar = container.querySelector('[data-testid="process-bar"]') as HTMLElement;
			expect(bar.getAttribute('data-cluster')).toBe('2');
			expect(bar.hasAttribute('data-selected')).toBe(true);
		});

		it('marks bars of a selected name covering several identities', () => {
			const data = [
				ev(1, 10, 11, { identityId: 7 }),
				ev(2, 12, 13, { identityId: 8 }),
				ev(3, 60, 90, { process: 'smbd' }),
			];
			useStore.getState().openGroup({ name: 'rsync', session: groupFromDatum(data.slice(0, 2))!.session });
			const { container } = renderTrack(data);
			const bars = [...container.querySelectorAll('[data-testid="process-bar"]')];
			expect(bars.map(b => b.hasAttribute('data-selected'))).toEqual([true, false]);
		});

		it('leaves a mixed cluster unmarked', () => {
			useStore.getState().openIdentity(7);
			const { container } = renderTrack([ev(1, 10, 11, { identityId: 7 }), ev(2, 12, 13, { identityId: 8 })]);
			const bar = container.querySelector('[data-testid="process-bar"]') as HTMLElement;
			expect(bar.hasAttribute('data-selected')).toBe(false);
		});
	});

	describe('wake-cause highlight', () => {
		const renderGrouped = (data: TimelineBar[]) =>
			render(
				<TimelineInteractionProvider onEmit={vi.fn()}>
					<ProcessActivityTrack
						data={data}
						scale={scale}
						window={win}
						now={100}
						panelId="tank"
						trackId="process"
						group="g"
					/>
				</TimelineInteractionProvider>,
			);
		const marks = (c: HTMLElement) =>
			[...c.querySelectorAll('[data-testid="process-bar"]')].map(b => b.getAttribute('data-highlight'));

		beforeEach(() => useStore.getState().setCauseHighlight('g', null));

		it('lights the hovered cause and dims the rest', () => {
			useStore.getState().setCauseHighlight('g', { process: 'smbd', source: 'process' });
			const { container } = renderGrouped([ev(1, 0, 20, { process: 'smbd' }), ev(2, 50, 70), txg(3, 90)]);
			expect(marks(container)).toEqual(['lit', 'dim', 'dim']);
		});

		it('lights a cluster holding the hovered cause among others', () => {
			useStore.getState().setCauseHighlight('g', { process: 'smbd', source: 'process' });
			const { container } = renderGrouped([ev(1, 10, 11), ev(2, 12, 13, { process: 'smbd' })]);
			const bar = container.querySelector('[data-testid="process-bar"]') as HTMLElement;
			expect(bar.getAttribute('data-cluster')).toBe('2');
			expect(bar.getAttribute('data-highlight')).toBe('lit');
		});

		it('matches a process-less cause by source and name', () => {
			useStore.getState().setCauseHighlight('g', { process: 'ZFS txg sync', source: 'txg' });
			const { container } = renderGrouped([ev(1, 0, 20, { process: 'ZFS txg sync' }), txg(2, 90)]);
			expect(marks(container)).toEqual(['dim', 'lit']);
		});

		it('paints a lit waker orange and a lit non-waker blue', () => {
			useStore.getState().setCauseHighlight('g', { process: 'smbd', source: 'process' });
			const { container } = renderGrouped([
				ev(1, 0, 20, { process: 'smbd', wokeDisk: true }),
				ev(2, 50, 70, { process: 'smbd' }),
			]);
			const fills = [...container.querySelectorAll<HTMLElement>('[data-testid="process-bar"]')].map(
				b => b.style.backgroundColor,
			);
			expect(fills).toEqual(['var(--tier-wake-dim)', 'var(--accent-dim)']);
		});

		it('marks only the lit wakers inside a cluster', () => {
			useStore.getState().setCauseHighlight('g', { process: 'smbd', source: 'process' });
			const { container } = renderGrouped([
				ev(1, 10, 11, { wokeDisk: true }),
				ev(2, 12, 13, { process: 'smbd', wokeDisk: true }),
			]);
			const bar = container.querySelector<HTMLElement>('[data-testid="process-bar"]')!;
			expect(bar.style.backgroundColor).toBe('var(--accent-dim)');
			expect(bar.querySelectorAll('[data-testid="wake-mark"]')).toHaveLength(1);
		});

		it('does not ring a lit bar like a selected one', () => {
			useStore.getState().setCauseHighlight('g', { process: 'smbd', source: 'process' });
			const { container } = renderGrouped([ev(1, 0, 20, { process: 'smbd' })]);
			expect(container.querySelector<HTMLElement>('[data-testid="process-bar"]')!.style.boxShadow).toBe('');
		});

		it('marks nothing with no cause hovered', () => {
			const { container } = renderGrouped([ev(1, 0, 20)]);
			expect(marks(container)).toEqual([null]);
		});
	});

	it('grows height with overlapping lanes', () => {
		expect(processTrackHeight([ev(1, 0, 40)])).toBe(PROCESS_LANE_H);
		expect(processTrackHeight([ev(1, 0, 40), ev(2, 10, 50)])).toBeGreaterThan(PROCESS_LANE_H);
	});

	it('caps its height at the lane budget however deep the concurrency', () => {
		const now = Date.now();
		const swarm = Array.from({ length: 60 }, (_, i) => ev(i, now - 1000, now + 1000));
		const capped = MAX_PROCESS_LANES * PROCESS_LANE_H + (MAX_PROCESS_LANES - 1) * PROCESS_LANE_GAP;
		expect(processTrackHeight(swarm)).toBe(capped);
	});
});
