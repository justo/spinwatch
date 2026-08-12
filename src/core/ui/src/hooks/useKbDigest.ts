import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { KbDigest } from '../api';

// The post-upgrade knowledge-base digest (#78), plus its dismissal.
//
// Returns null while loading and after dismissal, so a caller can render
// nothing without tracking that state itself. The digest is also null-shaped
// when `empty` — most loads change nothing, and a card reading "0 new" every
// deploy would be worse than no card.
export function useKbDigest(): { digest: KbDigest | null; dismiss: () => void } {
	const [digest, setDigest] = useState<KbDigest | null>(null);

	useEffect(() => {
		api
			.getKbDigest()
			.then(d => setDigest(d.empty ? null : d))
			.catch(() => {});
	}, []);

	const dismiss = useCallback(() => {
		// Optimistic: the card goes away immediately, and a failed POST just means
		// it reappears on the next load.
		setDigest(null);
		api.dismissKbDigest().catch(() => {});
	}, []);

	return { digest, dismiss };
}
