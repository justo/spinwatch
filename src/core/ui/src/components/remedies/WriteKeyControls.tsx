import { useState } from 'react';
import type { RemedyWriteKeyInfo } from '@spinwatch/shared';
import { api } from '../../api';

export const ROOT_WARNING =
	'A Full Admin key can change anything on your NAS. Deleting it here does not revoke it in TrueNAS.';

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
