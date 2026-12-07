import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { KbDigest } from '../api';

function isBucket(v: unknown, keys: readonly string[]): boolean {
	return typeof v === 'object' && v !== null && keys.every(k => typeof (v as Record<string, unknown>)[k] === 'number');
}

// A version-skewed server or a proxy answering 200 can hand back anything; the
// card reads every bucket unguarded, so anything short of the full shape is no digest (#254).
function isKbDigest(v: unknown): v is KbDigest {
	if (typeof v !== 'object' || v === null) return false;
	const d = v as Record<string, unknown>;
	return (
		['identified', 'reattributed', 'lost'].every(k => isBucket(d[k], ['identities', 'events'])) &&
		isBucket(d.guidanceUpdated, ['programs', 'events'])
	);
}

// The post-upgrade knowledge-base digest (#78), plus its dismissal.
//
// Returns null while loading and after dismissal, so a caller can render
// nothing without tracking that state itself. The digest is also null-shaped
// when `empty` — most loads change nothing, and a card reading "0 new" every
// deploy would be worse than no card.
export function useKbDigest(): {
	digest: KbDigest | null;
	dismiss: () => void;
	dismissFailed: boolean;
	dismissing: boolean;
} {
	const [digest, setDigest] = useState<KbDigest | null>(null);

	const [dismissFailed, setDismissFailed] = useState(false);
	const [dismissing, setDismissing] = useState(false);

	useEffect(() => {
		api
			.getKbDigest()
			.then(d => setDigest(isKbDigest(d) && !d.empty ? d : null))
			.catch(() => {
				// Optional notice: a failed read leaves it hidden.
			});
	}, []);

	const dismiss = useCallback(async () => {
		setDismissing(true);
		setDismissFailed(false);
		try {
			if ((await api.dismissKbDigest()).ok) setDigest(null);
			else setDismissFailed(true);
		} catch {
			setDismissFailed(true);
		} finally {
			setDismissing(false);
		}
	}, []);

	return { digest, dismiss, dismissFailed, dismissing };
}
