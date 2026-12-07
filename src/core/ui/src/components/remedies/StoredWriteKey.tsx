import { useEffect, useState } from 'react';
import type { RemedyWriteKeyInfo } from '@spinwatch/shared';
import { api } from '../../api';
import { DeleteWriteKey, PausedNote, ROOT_WARNING } from './WriteKeyControls';
import { ActionError } from '../ui/RequestError';

// On Settings, so a stored write key stays visible and deletable with System
// changes switched off, when its own page is hidden (#430).
export function StoredWriteKey() {
	const [key, setKey] = useState<RemedyWriteKeyInfo | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let live = true;
		Promise.resolve()
			.then(() => api.getRemedyWriteKey())
			.then(k => live && setKey(k))
			.catch(() => {
				// Optional row: a failed read leaves it hidden.
			});
		return () => {
			live = false;
		};
	}, []);

	if (!key?.configured) return null;

	return (
		<div className="sw-set-row" data-section="stored-write-key">
			<div>
				<div className="sw-set-label">Write key for managed fixes</div>
				<div className="sw-set-help">
					A key for <code>{key.username}</code> is stored.{' '}
					{key.paused_for !== undefined && <PausedNote address={key.paused_for} />} {ROOT_WARNING}
				</div>
				{error && <ActionError className="sw-set-help">{error}</ActionError>}
			</div>
			<div className="sw-set-control">
				<DeleteWriteKey onDeleted={setKey} onError={setError} />
			</div>
		</div>
	);
}
