import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import type { TimelineProcessEvent } from '@spinwatch/shared';

// Panel-local channel for discrete process-bar hover. The ProcessActivityTrack
// publishes the bar the cursor is on; the PowerStateTrack reads it (in a thin
// leaf overlay) to spotlight that process's time span. It is panel-scoped, so a
// secondary panel never dims from another panel's hover (design §2.2/§3.5).
// Phase 4's group provider can subsume this when cross-panel effects land.
interface ProcessHover {
	hovered: TimelineProcessEvent | null;
	setHovered: (ev: TimelineProcessEvent | null) => void;
}

const Ctx = createContext<ProcessHover>({ hovered: null, setHovered: () => {} });

export function ProcessHoverProvider({ children }: { children: ReactNode }) {
	const [hovered, setHovered] = useState<TimelineProcessEvent | null>(null);
	const value = useMemo(() => ({ hovered, setHovered }), [hovered]);
	return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useProcessHover(): ProcessHover {
	return useContext(Ctx);
}
