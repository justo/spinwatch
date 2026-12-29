import type { StateCreator } from 'zustand';
import type { SettingKey } from '../components/settings/changes';

export type SettingsEdits = Partial<Record<SettingKey, string>>;

// Unsaved Settings edits. Here rather than in the page, so leaving Settings and coming back keeps them.
export type SettingsSlice = {
	settingsEdits: SettingsEdits;
	settingsSaving: boolean;
	// A missing pool can confirm an earlier re-enable whose response was lost.
	unconfirmedPools: SettingKey[];
	// An import or reset replaced the database, so the reload that follows must not stop to ask.
	settingsReplaced: boolean;
	setSettingsEdit: (key: SettingKey, value: string) => void;
	dropSettingsEdits: (keys?: SettingKey[]) => void;
	replaceSettings: () => void;
};

export const createSettingsSlice: StateCreator<SettingsSlice, [], [], SettingsSlice> = set => ({
	settingsEdits: {},
	settingsSaving: false,
	unconfirmedPools: [],
	settingsReplaced: false,

	setSettingsEdit: (key, value) => {
		set(s => ({
			settingsEdits: { ...s.settingsEdits, [key]: value },
			unconfirmedPools: s.unconfirmedPools.filter(k => k !== key),
		}));
	},

	dropSettingsEdits: keys => {
		set(s => {
			if (!keys) return { settingsEdits: {}, unconfirmedPools: [] };
			const rest = { ...s.settingsEdits };
			for (const key of keys) delete rest[key];
			return { settingsEdits: rest, unconfirmedPools: s.unconfirmedPools.filter(k => !keys.includes(k)) };
		});
	},

	replaceSettings: () => {
		set({ settingsEdits: {}, unconfirmedPools: [], settingsReplaced: true });
	},
});

export const selectHasSettingsEdits = (s: SettingsSlice) => Object.keys(s.settingsEdits).length > 0;
