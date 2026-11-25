import { useState, type ReactNode } from 'react';
import type { RemedyWriteKeyInfo } from '@spinwatch/shared';
import { api } from '../../api';

export const ROOT_WARNING =
	'A SYSTEM_CRON_WRITE key can run any command as root on your NAS. SpinWatch uses it only for changes you confirm here. ' +
	'Deleting it here does not revoke it in TrueNAS.';

export function RootWarning({ children }: { children?: ReactNode }) {
	return (
		<p className="sw-remedy__text sw-remedy__text--warn" role="note" data-warning="root">
			{ROOT_WARNING} {children}
		</p>
	);
}

// Stored, but lent to nothing while the TrueNAS address differs from its own (#489).
export function PausedNote({ address }: { address: string }) {
	return (
		<strong data-note="write-key-paused">
			{address ? (
				<>
					Paused: it was entered for <code>{address}</code>.
				</>
			) : (
				'Paused: enter it again.'
			)}
		</strong>
	);
}

export function DeleteWriteKey({
	onDeleted,
	onError,
}: {
	onDeleted: (key: RemedyWriteKeyInfo) => void;
	onError: (error: string | null) => void;
}) {
	const [confirm, setConfirm] = useState(false);
	const [busy, setBusy] = useState(false);
	const remove = async () => {
		setBusy(true);
		onError(null);
		try {
			const key = await api.deleteRemedyWriteKey();
			setConfirm(false);
			onDeleted(key);
		} catch (e) {
			onError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};

	return confirm ? (
		<>
			<button type="button" className="sw-btn sw-btn--danger" onClick={() => void remove()} disabled={busy}>
				Delete it now
			</button>
			<button type="button" className="sw-btn sw-btn--ghost" onClick={() => setConfirm(false)} disabled={busy}>
				Keep it
			</button>
		</>
	) : (
		<button type="button" className="sw-btn sw-btn--secondary" onClick={() => setConfirm(true)}>
			Delete key
		</button>
	);
}
