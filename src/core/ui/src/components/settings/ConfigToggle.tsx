import { ActionError } from '../ui/RequestError';
import { Toggle } from '../ui/Toggle';
import { useImmediateChange } from './changes';

type Props = {
	id: string;
	label: string;
	help: string;
	anchor: string;
	checked: boolean;
	disabled: boolean;
	onChange: (v: boolean) => Promise<void>;
};

export function ConfigToggle({ id, label, help, anchor, checked, disabled, onChange }: Props) {
	const { apply, busy, error } = useImmediateChange();
	return (
		<div className="sw-set-row sw-set-row--switch">
			<div>
				<div className="sw-set-label">{label}</div>
				<div className="sw-set-help">{help}</div>
				{error && (
					<div className="sw-set-note">
						<ActionError className="sw-set-status--alert">Not changed: {error}</ActionError>
					</div>
				)}
			</div>
			<div className="sw-set-control">
				<Toggle
					label={label}
					checked={checked}
					disabled={disabled}
					busy={busy}
					onChange={v => void apply({ id, label, value: v ? 'on' : 'off', anchor }, () => onChange(v))}
				/>
			</div>
		</div>
	);
}
