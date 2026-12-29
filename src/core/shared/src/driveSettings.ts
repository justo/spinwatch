// The disk settings TrueNAS holds, as its Disks page shows them. The probe checks
// the same lists before it writes (internal/remedies/disks.go).
export const HDD_STANDBY_VALUES = ['ALWAYS ON', '5', '10', '20', '30', '60', '120', '180', '240', '300', '330'];
export const APM_VALUES = ['DISABLED', '1', '64', '127', '128', '192', '254'];
export const MAX_DRIVE_DESCRIPTION = 120;

export type DriveSettingsValues = { description: string; hdd_standby: string; adv_power_mgmt: string };
export type DriveSettingsField = keyof DriveSettingsValues;
export const DRIVE_SETTINGS_FIELDS: DriveSettingsField[] = ['description', 'hdd_standby', 'adv_power_mgmt'];

export type DriveSettings = DriveSettingsValues & {
	disk_id: number;
	pool: string | null;
	// TrueNAS's key for the physical disk; it stays with the drive when sdX moves.
	identifier: string;
	name: string;
	serial: string;
	model: string;
	size: number | null;
	transfer_mode: string;
	rotation_rate: number | null;
};

// Why the settings cannot be edited, and the page that fixes it.
export type DriveSettingsLock = { reason: string; path: '/settings' | '/changes' };
export type DriveSettingsList = { drives: DriveSettings[]; locked: DriveSettingsLock | null };

export type DriveSettingsChange = {
	identifier: string;
	// The value each changed field replaces, so an edit made in TrueNAS meanwhile is not overwritten.
	expected: Partial<DriveSettingsValues>;
	set: Partial<DriveSettingsValues>;
};

export type DriveSettingsResult = {
	ok: boolean;
	code: string;
	message: string;
	disks: { identifier: string; code: string; message: string }[];
};
