import { useEffect, useState } from 'react';
import type { WakeSmbClients, WakeSmbSession } from '@spinwatch/shared';
import { isActorSource } from '@spinwatch/shared';
import { api, type WakeAttribution } from '../api';

// The sample attaches after the wake row is stored, so a just-detected wake has none yet.
// The probe call it waits on times out in 5s, so past this age a missing sample is final.
const SAMPLE_GRACE_SECONDS = 60;
export const SAMPLE_RETRY_MS = 3_000;
// Bounds polling by count too, since the age test reads the browser clock against the NAS's.
export const SAMPLE_RETRIES = Math.ceil((SAMPLE_GRACE_SECONDS * 1000) / SAMPLE_RETRY_MS);

const EVIDENCE_NOTE =
	'Clients Samba held when the wake was detected. A connected client is not proof it caused the wake, ' +
	'and one that disconnected before the sample is missing.';
const CONTEXT_NOTE =
	'Clients Samba held when the wake was detected. smbd was verified writing the data that woke the pool; ' +
	'these connections are context for which client it served, not proof of one. ' +
	'A client that disconnected before the sample is missing.';

// Matches the collapsed `smbd` identity and per-client comms recorded before it (`smbd[192.0.2.`).
// A containerised smbd is excluded: the probe samples the host's Samba, which knows none of its clients.
export function isSmbdAttribution(
	a: Pick<WakeAttribution, 'source' | 'process_name' | 'raw_process_name' | 'container_id' | 'container_name'>,
): boolean {
	if (!isActorSource(a.source) || a.container_id || a.container_name) return false;
	return [a.process_name, a.raw_process_name].some(n => n != null && /^smbd(\[|$)/.test(n));
}

type State =
	| { status: 'loading' }
	| { status: 'failed' }
	| { status: 'loaded'; data: WakeSmbClients; awaiting: boolean };

function awaitingSample(data: WakeSmbClients, wokenAt: number): boolean {
	return data.sampled_at === null && data.error === null && Date.now() / 1000 - wokenAt < SAMPLE_GRACE_SECONDS;
}

function useWakeSmbClients(eventId: number, wokenAt: number): State {
	const [state, setState] = useState<State>({ status: 'loading' });
	useEffect(() => {
		const ctrl = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let retries = 0;
		let last: WakeSmbClients | null = null;
		setState({ status: 'loading' });
		const settle = (data: WakeSmbClients) => {
			last = data;
			const awaiting = awaitingSample(data, wokenAt) && retries < SAMPLE_RETRIES;
			setState({ status: 'loaded', data, awaiting });
			if (awaiting) {
				retries++;
				timer = setTimeout(load, SAMPLE_RETRY_MS);
			}
		};
		const load = () =>
			api.getEventSmb(eventId, ctrl.signal).then(
				data => {
					if (!ctrl.signal.aborted) settle(data);
				},
				() => {
					if (ctrl.signal.aborted) return;
					// A failed retry keeps what already loaded and keeps waiting for the sample.
					if (last) settle(last);
					else setState({ status: 'failed' });
				},
			);
		load();
		return () => {
			ctrl.abort();
			clearTimeout(timer);
		};
	}, [eventId, wokenAt]);
	return state;
}

function SessionLine({ s }: { s: WakeSmbSession }) {
	const address = s.ips.length > 0 ? s.ips.join(', ') : s.machine || '—';
	const machine = s.machine && !s.ips.includes(s.machine) && s.machine !== address ? s.machine : null;
	return (
		<li data-testid="smb-session">
			<span className="sw-mono" title={s.addresses.join(', ') || undefined}>
				{address}
			</span>
			{s.username && <span title="SMB user"> · {s.username}</span>}
			{machine && <span title="Client machine name"> · {machine}</span>}
		</li>
	);
}

function summary(state: State): { text: string; title?: string } | null {
	if (state.status === 'loading') return { text: 'loading…' };
	if (state.status === 'failed') return { text: 'could not load' };
	const { data } = state;
	if (data.error !== null) {
		return { text: 'sampling failed', title: data.error };
	}
	if (data.sampled_at === null) {
		return state.awaiting
			? { text: 'not sampled yet' }
			: { text: 'not sampled', title: 'No sample was taken for this wake.' };
	}
	if (data.sessions.length === 0) return { text: 'none connected' };
	return null;
}

// `verifiedWriter`: smbd is the proven actor, so the sample only says who was connected.
export function SmbClients({
	eventId,
	wokenAt,
	verifiedWriter = false,
}: {
	eventId: number;
	wokenAt: number;
	verifiedWriter?: boolean;
}) {
	const state = useWakeSmbClients(eventId, wokenAt);
	const line = summary(state);
	return (
		<div
			data-testid="smb-clients"
			title={verifiedWriter ? CONTEXT_NOTE : EVIDENCE_NOTE}
			style={{
				color: 'var(--color-muted)',
				fontSize: 11,
				marginTop: 2,
				whiteSpace: 'normal',
				overflowWrap: 'anywhere',
			}}
		>
			<span>{verifiedWriter ? 'SMB connection context' : 'SMB clients at wake'}</span>
			{line ? (
				<span title={line.title} data-testid="smb-clients-status">
					{' '}
					· {line.text}
				</span>
			) : (
				state.status === 'loaded' && (
					<ul style={{ listStyle: 'none', margin: 0, padding: 0, color: 'var(--fg-2)' }}>
						{state.data.sessions.map(s => (
							<SessionLine key={s.session_id} s={s} />
						))}
					</ul>
				)
			)}
		</div>
	);
}
