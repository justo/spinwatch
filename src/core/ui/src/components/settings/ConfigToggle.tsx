import { Toggle } from '../ui/Toggle';

type Props = {
	label: string;
	help: string;
	checked: boolean;
	disabled: boolean;
	onChange: (v: boolean) => void;
};

export function ConfigToggle({ label, help, checked, disabled, onChange }: Props) {
	return (
		<div className="sw-set-row sw-set-row--switch">
			<div>
				<div className="sw-set-label">{label}</div>
				<div className="sw-set-help">{help}</div>
			</div>
			<div className="sw-set-control">
				<Toggle label={label} checked={checked} disabled={disabled} onChange={onChange} />
			</div>
		</div>
	);
}
