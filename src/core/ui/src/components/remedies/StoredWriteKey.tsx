import { useEffect, useState } from 'react';
import type { RemedyWriteKeyInfo } from '@spinwatch/shared';
import { api } from '../../api';
import { ROOT_WARNING } from './ManagedPath';

// On Settings, so a stored write key stays visible and deletable with System
// changes switched off, when its own page is hidden (#430).
export function StoredWriteKey() {
	const [key, setKey] = useState<RemedyWriteKeyInfo | null>(null);
	const [confirm, setConfirm] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let live = true;
		Promise.resolve()
			.then(() => api.getRemedyWriteKey())
			.then(k => live && setKey(k))
			.catch(() => {});
		return () => {
			live = false;
		};
	}, []);

	if (!key?.configured) return null;
	const remove = async () => {
		setError(null);
		try {
			setKey(await api.deleteRemedyWriteKey());
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
	};
	return (
		<div className="sw-set-row" data-section="stored-write-key">
			<div>
				<div className="sw-set-label">Write key for managed fixes</div>
				<div className="sw-set-help">
					A key for <code>{key.username}</code> is stored. {ROOT_WARNING}
				</div>
				{error && (
					<div className="sw-set-help" role="alert">
						{error}
					</div>
				)}
			</div>
			<div className="sw-set-control">
				{confirm ? (
					<>
						<button type="button" className="sw-btn sw-btn--danger" onClick={() => void remove()}>
							Delete it now
						</button>
						<button type="button" className="sw-btn sw-btn--ghost" onClick={() => setConfirm(false)}>
							Keep it
						</button>
					</>
				) : (
					<button type="button" className="sw-btn sw-btn--secondary" onClick={() => setConfirm(true)}>
						Delete key
					</button>
				)}
			</div>
		</div>
	);
}
