import { useCallback, useEffect, useState } from 'react';
import { api, type Sampler } from '../api';

// Live-validation samplers (#271). `null` covers both "not asked yet" and "no
// devtools service deployed"; the nav and the route treat those identically.
export function useSamplers(): { samplers: Sampler[] | null; loading: boolean; reload: () => void } {
	const [samplers, setSamplers] = useState<Sampler[] | null>(null);
	const [loading, setLoading] = useState(true);
	const [nonce, setNonce] = useState(0);

	useEffect(() => {
		let active = true;
		setLoading(true);
		api
			.getSamplers()
			.then(list => active && setSamplers(list))
			.catch(() => active && setSamplers(null))
			.finally(() => active && setLoading(false));
		return () => {
			active = false;
		};
	}, [nonce]);

	return { samplers, loading, reload: useCallback(() => setNonce(n => n + 1), []) };
}
