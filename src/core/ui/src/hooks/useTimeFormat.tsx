import { isPreview } from '../previewMode';
import { createContext, useContext, useState, type ReactNode } from 'react';

type Ctx = { hour12: boolean; setHour12: (v: boolean) => void };

const TimeFormatContext = createContext<Ctx>({ hour12: true, setHour12: () => {} });

export function TimeFormatProvider({ children }: { children: ReactNode }) {
	const [hour12, setRaw] = useState(() => {
		try {
			return localStorage.getItem('timeFormat') !== '24h';
		} catch {
			return true;
		}
	});

	function setHour12(v: boolean) {
		setRaw(v);
		try {
			if (!isPreview) localStorage.setItem('timeFormat', v ? '12h' : '24h');
		} catch {
			// storage blocked: the choice just doesn't persist
		}
	}

	return <TimeFormatContext.Provider value={{ hour12, setHour12 }}>{children}</TimeFormatContext.Provider>;
}

export function useTimeFormat() {
	return useContext(TimeFormatContext);
}

export function fmtTimestamp(ts: number, hour12: boolean): string {
	return new Date(ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12 });
}

export function fmtDatetime(ts: number, hour12: boolean): string {
	return new Date(ts * 1000).toLocaleString([], {
		month: 'short',
		day: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
		hour12,
	});
}
