import { useCallback, useEffect, useMemo, useState } from 'react';
import { SYSTEM_CHANGES_KEY, systemChangesEnabled } from '@spinwatch/shared';
import { setSystemChangesEnabled } from '../../hooks/useSystemChangesEnabled';
import { api } from '../../api';
import { useStore } from '../../store';
import type { Outcome } from './changes';
import { NUMBER_KEYS, NUMBER_SETTINGS, parseNumber, type NumberKey } from './numberSettings';

// `from` is null until the stored values have loaded.
export type UnsavedEdit = { key: NumberKey; from: string | null; to: string; valid: boolean };

export type SettingsConfig = ReturnType<typeof useSettingsConfig>;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const storedValue = (cfg: Record<string, string>, key: NumberKey) => cfg[key] ?? NUMBER_SETTINGS[key].fallback;

export function useSettingsConfig() {
	const [saved, setSaved] = useState<Record<string, string> | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	const saving = useStore(s => s.settingsSaving);
	const [saveError, setSaveError] = useState<string | null>(null);
	const edits = useStore(s => s.settingsEdits);

	// Returning while a save is in flight must not load the pre-save values.
	const switchesPending = useStore(s => s.settingsSwitchesPending);
	const needsLoad = !saved && !saving && switchesPending === 0;
	useEffect(() => {
		if (!needsLoad) return;
		let live = true;
		api.getConfig().then(
			cfg => {
				if (!live) return;
				setSaved(cfg);
				setSystemChangesEnabled(systemChangesEnabled(cfg));
				setLoadError(null);
				const { settingsEdits, dropSettingsEdits } = useStore.getState();
				dropSettingsEdits(NUMBER_KEYS.filter(k => parseNumber(k, settingsEdits[k] ?? '') === storedValue(cfg, k)));
			},
			e => live && setLoadError(message(e)),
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

	// Core can commit some or all fields before a request fails. Read back only the
	// submitted keys so a concurrent switch or numeric save keeps its own result.
	const write = useCallback(async (patch: Record<string, string>) => {
		try {
			await api.patchConfig(patch);
			setSaved(prev => prev && { ...prev, ...patch });
			return { confirmed: patch, error: null };
		} catch (e) {
			const current = await api.getConfig().catch(() => null);
			if (!current) {
				setSaved(null);
				return { confirmed: null, error: message(e) };
			}
			const values = Object.fromEntries(Object.keys(patch).map(key => [key, current[key]]));
			setSaved(prev => prev && { ...prev, ...values });
			const confirmed = Object.fromEntries(Object.entries(patch).filter(([key, value]) => current[key] === value));
			return { confirmed, error: message(e) };
		}
	}, []);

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
			const { confirmed, error } = await write(patch);
			const keys = Object.keys(confirmed ?? {}) as NumberKey[];
			if (!confirmed) setSaveError('Could not confirm the save. Check the stored values before discarding edits.');
			else if (keys.length < Object.keys(patch).length)
				setSaveError(`Save failed: ${error}. Your remaining edits are still here.`);
			if (!keys.length) return null;
			useStore.getState().dropSettingsEdits(keys);
			return confirmed;
		} finally {
			useStore.setState({ settingsSaving: false });
		}
	}, [write]);

	const saveNow = useCallback(
		async (key: string, value: string): Promise<Outcome | void> => {
			useStore.setState(s => ({ settingsSwitchesPending: s.settingsSwitchesPending + 1 }));
			try {
				const { confirmed, error } = await write({ [key]: value });
				if (!confirmed) return { state: 'unconfirmed', note: error };
				if (confirmed[key] !== value) throw new Error(error ?? 'Change was not saved');
				if (key === SYSTEM_CHANGES_KEY) setSystemChangesEnabled(systemChangesEnabled(confirmed));
			} finally {
				useStore.setState(s => ({ settingsSwitchesPending: s.settingsSwitchesPending - 1 }));
			}
		},
		[write],
	);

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
