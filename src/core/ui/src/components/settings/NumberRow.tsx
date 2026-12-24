import { CheckIcon } from '../ui/StatusIcons';
import { formatNumber, MAX_SETTING_VALUE, NUMBER_SETTINGS, numberHint, type NumberKey } from './numberSettings';
import type { SettingsConfig } from './useSettingsConfig';

type Props = {
	name: NumberKey;
	config: SettingsConfig;
	/** Saved during this visit. */
	justSaved: boolean;
	/** Set while the setting has no effect; an unsaved edit stays editable. */
	idle?: boolean;
	onEnter: () => void;
};

export function NumberRow({ name, config, justSaved, idle = false, onEnter }: Props) {
	const { label, help, unit, min, max = MAX_SETTING_VALUE } = NUMBER_SETTINGS[name];
	const edit = config.unsaved.find(e => e.key === name);
	const noteId = `${name}-note`;

	return (
		<div className="sw-set-row">
			<div>
				<label className="sw-set-label" htmlFor={name}>
					{label}
				</label>
				<div className="sw-set-help">{help}</div>
				<div id={noteId} className="sw-set-note">
					{edit ? (
						edit.valid ? (
							<span className="sw-set-status--warn">
								Not saved{edit.from !== null && ` · was ${formatNumber(name, edit.from)}`}
							</span>
						) : (
							<span className="sw-set-status--alert">{numberHint(name)}</span>
						)
					) : (
						justSaved && (
							<span className="sw-set-status--ok">
								<CheckIcon size={10} /> Saved
							</span>
						)
					)}
				</div>
			</div>
			<div className="sw-set-control">
				<input
					id={name}
					type="number"
					inputMode="numeric"
					min={min}
					max={max}
					required
					className={'sw-input' + (edit ? ' is-unsaved' : '')}
					value={config.value(name)}
					aria-describedby={noteId}
					aria-invalid={edit && !edit.valid ? true : undefined}
					readOnly={config.saving}
					disabled={!edit && (idle || !config.saved)}
					onChange={e => config.edit(name, e.target.value)}
					onKeyDown={e => e.key === 'Enter' && onEnter()}
				/>
				<span className="sw-unit">{unit}</span>
			</div>
		</div>
	);
}
