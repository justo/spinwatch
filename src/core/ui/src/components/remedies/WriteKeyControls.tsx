import { useState } from 'react';
import type { RemedyWriteKeyInfo } from '@spinwatch/shared';
import { api } from '../../api';

export const ROOT_WARNING =
	'A key with the SYSTEM_CRON_WRITE role can create and run any command as root on your NAS. ' +
	'SpinWatch stores it, lends it to the probe only for a change you confirm here, and uses it for nothing else. ' +
	'Delete it when you no longer want SpinWatch to make changes, and revoke it in TrueNAS too: ' +
	'deleting it here removes only SpinWatch’s copy.';

export function RootWarning() {
	return (
		<p className="sw-remedy__text sw-remedy__text--warn" role="note" data-warning="root">
			{ROOT_WARNING}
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
