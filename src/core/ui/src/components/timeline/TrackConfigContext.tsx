import { createContext, useContext } from 'react';
import { useStore } from '../../store';
import type { TrackConfig } from '../../store/timelineSlice';

type TrackConfigValue = { tracks: TrackConfig; setTrackConfig: (config: Partial<TrackConfig>) => void };

const TrackConfigContext = createContext<TrackConfigValue | null>(null);

// The homepage keeps its own track options (#605); without a provider, panels use the shared ones.
export const TrackConfigProvider = TrackConfigContext.Provider;

export function useTrackConfig(): TrackConfigValue {
	const scoped = useContext(TrackConfigContext);
	const tracks = useStore(s => s.tracks);
	const setTrackConfig = useStore(s => s.setTrackConfig);
	return scoped ?? { tracks, setTrackConfig };
}
