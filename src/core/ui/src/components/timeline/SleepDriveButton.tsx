import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { ActionError } from '../ui/RequestError';

// Spinning a drive down is a real, physical action on live hardware, so the
// control asks before it fires. The confirm is inline rather than a dialog: it
// belongs to one row among many, and a modal would lose which drive it meant.
// The button widens in place into "Sleep? ✓ ✕", which keeps the target next to
// the pointer and stays cancellable by Escape, blur or the ✕.
type Phase = 'idle' | 'confirming' | 'pending' | 'done' | 'failed';

export interface SleepDriveButtonProps {
	// One id parks a drive; several park every member of a pool.
	diskIds: number[];
	// Member rows sit a step down the hierarchy and use the smaller size.
	size?: 'sm' | 'md';
}

// How long the result state holds before the control returns to idle. Also acts
// as the cooldown — a parked drive takes a moment to actually report STANDBY,
// and re-issuing during that window is pointless.
const RESULT_MS = 3000;

export function SleepDriveButton({ diskIds, size = 'md' }: SleepDriveButtonProps) {
	const [phase, setPhase] = useState<Phase>('idle');
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const wrapRef = useRef<HTMLSpanElement>(null);

	const noun = diskIds.length > 1 ? 'pool' : 'disk';
	const px = size === 'sm' ? 18 : 22;
	const fs = size === 'sm' ? 9 : 9.5;

	useEffect(
		() => () => {
			if (timer.current) clearTimeout(timer.current);
		},
		[],
	);

	// Escape backs out of the confirm, matching every other dismissable thing.
	useEffect(() => {
		if (phase !== 'confirming') return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') setPhase('idle');
		};
		document.addEventListener('keydown', onKey);
		return () => document.removeEventListener('keydown', onKey);
	}, [phase]);

	const settle = (next: Phase) => {
		setPhase(next);
		timer.current = setTimeout(() => setPhase('idle'), RESULT_MS);
	};

	// Rows toggle expansion on click, so every handler stops propagation.
	const stop = (e: React.MouseEvent) => {
		e.stopPropagation();
		e.preventDefault();
	};

	const confirm = async (e: React.MouseEvent) => {
		stop(e);
		setPhase('pending');
		const results = await Promise.allSettled(diskIds.map(id => api.sleepDrive(id)));
		settle(results.some(result => result.status === 'rejected' || !result.value.ok) ? 'failed' : 'done');
	};

	if (phase === 'idle') {
		return (
			<span ref={wrapRef} style={{ display: 'inline-flex' }}>
				<button
					type="button"
					aria-label={`Sleep ${noun}`}
					title={`Sleep ${noun}`}
					onClick={e => {
						stop(e);
						setPhase('confirming');
					}}
					className="sw-sleepbtn"
					style={{ width: px, height: px }}
				>
					<SpinDownIcon size={size === 'sm' ? 10 : 12} />
				</button>
			</span>
		);
	}

	if (phase === 'confirming') {
		return (
			<span
				ref={wrapRef}
				className="sw-sleepbtn__confirm"
				onBlur={e => {
					if (!e.currentTarget.contains(e.relatedTarget as Node)) setPhase('idle');
				}}
				style={{ fontSize: fs }}
			>
				<span style={{ color: 'var(--fg-2)' }}>Sleep {noun}?</span>
				<button
					type="button"
					aria-label={`Confirm sleep ${noun}`}
					title={`Sleep ${noun}`}
					onClick={confirm}
					className="sw-sleepbtn__yes"
					// Focus lands here so Enter confirms and Escape cancels.
					autoFocus
				>
					Sleep
				</button>
				<button
					type="button"
					aria-label="Cancel"
					title="Cancel"
					onClick={e => {
						stop(e);
						setPhase('idle');
					}}
					className="sw-sleepbtn__no"
				>
					✕
				</button>
			</span>
		);
	}

	// pending / done / failed — a status word in the same slot, so the row's
	// right edge doesn't reflow between states.
	if (phase === 'failed')
		return (
			<ActionError className="" style={{ fontSize: fs, whiteSpace: 'nowrap', color: 'var(--error)' }}>
				Sleep failed
			</ActionError>
		);
	const text = phase === 'pending' ? 'Sleeping…' : 'Sleeping';
	return (
		<span
			role="status"
			style={{
				fontSize: fs,
				whiteSpace: 'nowrap',
				color: 'var(--fg-3)',
			}}
		>
			{text}
		</span>
	);
}

// The IEC 5009 standby glyph. An arrow-dropping-to-a-baseline was the first
// attempt and read as "download" — a metaphor too established to fight. The
// state this control puts a drive into is literally called STANDBY, so the
// symbol for standby is both the accurate and the familiar choice.
function SpinDownIcon({ size }: { size: number }) {
	return (
		<svg width={size} height={size} viewBox="0 0 12 12" fill="none" aria-hidden="true" focusable="false">
			<path
				d="M3.2 3.4a4.3 4.3 0 1 0 5.6 0"
				stroke="currentColor"
				strokeWidth="1.3"
				strokeLinecap="round"
				fill="none"
			/>
			<path d="M6 1.4v4.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
		</svg>
	);
}
