import { useEffect, useState } from 'react';
import type { WakeSmbClients, WakeSmbSession } from '@spinwatch/shared';
import { api, type WakeAttribution } from '../api';

// The sample attaches after the wake row is stored, so a just-detected wake has none yet.
// The probe call it waits on times out in 5s, so past this age a missing sample is final.
export const SAMPLE_GRACE_SECONDS = 60;
export const SAMPLE_RETRY_MS = 3_000;

const EVIDENCE_NOTE =
	'Clients Samba held when the wake was detected. A connected client is not proof it caused the wake, ' +
	'and one that disconnected before the sample is missing.';

// Matches the collapsed `smbd` identity and per-client comms recorded before it (`smbd[192.0.2.`).
export function isSmbdAttribution(a: Pick<WakeAttribution, 'source' | 'process_name' | 'raw_process_name'>): boolean {
	if (a.source !== 'file') return false;
	return [a.process_name, a.raw_process_name].some(n => n != null && /^smbd(\[|$)/.test(n));
}

type State = { status: 'loading' } | { status: 'failed' } | { status: 'loaded'; data: WakeSmbClients };

function awaitingSample(data: WakeSmbClients, wokenAt: number): boolean {
	return data.sampled_at === null && data.error === null && Date.now() / 1000 - wokenAt < SAMPLE_GRACE_SECONDS;
}

export function useWakeSmbClients(eventId: number, wokenAt: number): State {
	const [state, setState] = useState<State>({ status: 'loading' });
	useEffect(() => {
		const ctrl = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		setState({ status: 'loading' });
		const load = () =>
			api.getEventSmb(eventId, ctrl.signal).then(
				data => {
					if (ctrl.signal.aborted) return;
					setState({ status: 'loaded', data });
					if (awaitingSample(data, wokenAt)) timer = setTimeout(load, SAMPLE_RETRY_MS);
				},
				() => {
					if (!ctrl.signal.aborted) setState({ status: 'failed' });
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

function summary(state: State, wokenAt: number): { text: string; title?: string } | null {
	if (state.status === 'loading') return { text: 'loading…' };
	if (state.status === 'failed') return { text: 'could not load' };
	const { data } = state;
	if (data.error !== null) {
		return { text: 'sampling failed', title: data.error };
	}
	if (data.sampled_at === null) {
		return awaitingSample(data, wokenAt)
			? { text: 'not sampled yet' }
			: { text: 'not sampled', title: 'No sample was taken for this wake.' };
	}
	if (data.sessions.length === 0) return { text: 'none connected' };
	return null;
}

export function SmbClients({ eventId, wokenAt }: { eventId: number; wokenAt: number }) {
	const state = useWakeSmbClients(eventId, wokenAt);
	const line = summary(state, wokenAt);
	return (
		<div
			data-testid="smb-clients"
			title={EVIDENCE_NOTE}
			style={{
				color: 'var(--color-muted)',
				fontSize: 11,
				marginTop: 2,
				whiteSpace: 'normal',
				overflowWrap: 'anywhere',
			}}
		>
			<span>SMB clients at wake</span>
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
