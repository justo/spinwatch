import type { StateCreator } from 'zustand';
import type { NumberKey } from '../components/settings/numberSettings';

export type SettingsEdits = Partial<Record<NumberKey, string>>;

// Unsaved Settings edits. Here rather than in the page, so leaving Settings and coming back keeps them.
export type SettingsSlice = {
	settingsEdits: SettingsEdits;
	settingsSaving: boolean;
	settingsSwitchesPending: number;
	// An import or reset replaced the database, so the reload that follows must not stop to ask.
	settingsReplaced: boolean;
	setSettingsEdit: (key: NumberKey, value: string) => void;
	dropSettingsEdits: (keys?: NumberKey[]) => void;
	replaceSettings: () => void;
};

export const createSettingsSlice: StateCreator<SettingsSlice, [], [], SettingsSlice> = set => ({
	settingsEdits: {},
	settingsSaving: false,
	settingsSwitchesPending: 0,
	settingsReplaced: false,

	setSettingsEdit: (key, value) => {
		set(s => ({ settingsEdits: { ...s.settingsEdits, [key]: value } }));
	},

	dropSettingsEdits: keys => {
		set(s => {
			if (!keys) return { settingsEdits: {} };
			const rest = { ...s.settingsEdits };
			for (const key of keys) delete rest[key];
			return { settingsEdits: rest };
		});
	},

	replaceSettings: () => {
		set({ settingsEdits: {}, settingsReplaced: true });
	},
});

export const selectHasSettingsEdits = (s: SettingsSlice) => Object.keys(s.settingsEdits).length > 0;
