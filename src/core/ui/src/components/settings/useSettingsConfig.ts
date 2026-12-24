import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../api';
import { useStore } from '../../store';
import { NUMBER_KEYS, NUMBER_SETTINGS, parseNumber, type NumberKey } from './numberSettings';

// `from` is null until the stored values have loaded.
export type UnsavedEdit = { key: NumberKey; from: string | null; to: string; valid: boolean };

export type SettingsConfig = ReturnType<typeof useSettingsConfig>;

const storedValue = (cfg: Record<string, string>, key: NumberKey) => cfg[key] ?? NUMBER_SETTINGS[key].fallback;

export function useSettingsConfig() {
	const [saved, setSaved] = useState<Record<string, string> | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	const saving = useStore(s => s.settingsSaving);
	const [saveError, setSaveError] = useState<string | null>(null);
	const edits = useStore(s => s.settingsEdits);

	// Returning while a save is in flight must not load the pre-save values.
	const needsLoad = !saved && !saving;
	useEffect(() => {
		if (!needsLoad) return;
		let live = true;
		api.getConfig().then(
			cfg => {
				if (!live) return;
				setSaved(cfg);
				setLoadError(null);
				const { settingsEdits, dropSettingsEdits } = useStore.getState();
				dropSettingsEdits(NUMBER_KEYS.filter(k => parseNumber(k, settingsEdits[k] ?? '') === storedValue(cfg, k)));
			},
			e => live && setLoadError(e instanceof Error ? e.message : String(e)),
		);
		return () => {
			live = false;
		};
	}, [attempt, needsLoad]);

	const unsaved = useMemo<UnsavedEdit[]>(
		() =>
			NUMBER_KEYS.flatMap(key => {
				const to = edits[key];
				if (to === undefined) return [];
				return [{ key, from: saved && storedValue(saved, key), to, valid: parseNumber(key, to) !== null }];
			}),
		[saved, edits],
	);

	const edit = useCallback(
		(key: NumberKey, raw: string) => {
			setSaveError(null);
			const store = useStore.getState();
			if (saved && parseNumber(key, raw) === storedValue(saved, key)) store.dropSettingsEdits([key]);
			else store.setSettingsEdit(key, raw);
		},
		[saved],
	);

	const discard = useCallback(() => {
		setSaveError(null);
		useStore.getState().dropSettingsEdits();
	}, []);

	// Sends only the edited keys, so a save here cannot undo a change made in another tab.
	// Resolves to what was saved, or null when nothing was.
	const save = useCallback(async (): Promise<Partial<Record<NumberKey, string>> | null> => {
		const patch: Partial<Record<NumberKey, string>> = {};
		const sent = useStore.getState().settingsEdits;
		for (const key of Object.keys(sent) as NumberKey[]) {
			const value = parseNumber(key, sent[key]!);
			if (value === null) return null;
			patch[key] = value;
		}
		useStore.setState({ settingsSaving: true });
		setSaveError(null);
		try {
			await api.patchConfig(patch);
			// With nothing loaded, the patch alone would pass every other setting off as its default.
			if (saved) setSaved(prev => ({ ...prev, ...patch }));
			useStore.getState().dropSettingsEdits(Object.keys(patch) as NumberKey[]);
			return patch;
		} catch (e) {
			setSaveError(e instanceof Error ? e.message : String(e));
			return null;
		} finally {
			useStore.setState({ settingsSaving: false });
		}
	}, [saved]);

	const saveNow = useCallback(async (key: string, value: string) => {
		await api.patchConfig({ [key]: value });
		setSaved(prev => ({ ...prev, [key]: value }));
	}, []);

	return {
		saved,
		loadError,
		retry: useCallback(() => setAttempt(n => n + 1), []),
		edits,
		unsaved,
		edit,
		discard,
		save,
		saving,
		saveError,
		saveNow,
		value: (key: NumberKey) => edits[key] ?? (saved ? storedValue(saved, key) : ''),
	};
}
