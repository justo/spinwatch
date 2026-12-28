import { useEffect } from 'react';
import { selectHasSettingsEdits } from '../store/settingsSlice';
import { useStore } from '../store';

// Leaving Settings keeps its edits, so only closing or reloading the tab can lose them.
export function useUnsavedSettingsWarning() {
	const unsaved = useStore(selectHasSettingsEdits);
	useEffect(() => {
		if (!unsaved) return;
		// Reads the store again: a database reset drops the edits and reloads before this effect is torn down.
		const warn = (e: BeforeUnloadEvent) => {
			if (selectHasSettingsEdits(useStore.getState())) e.preventDefault();
		};
		window.addEventListener('beforeunload', warn);
		return () => window.removeEventListener('beforeunload', warn);
	}, [unsaved]);
}
