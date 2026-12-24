import { useEffect, useRef } from 'react';
import { ActionError } from '../ui/RequestError';
import { Toggle } from '../ui/Toggle';
import { type Outcome, useImmediateChange } from './changes';

type Props = {
	id: string;
	label: string;
	help: string;
	anchor: string;
	checked: boolean;
	disabled: boolean;
	onChange: (v: boolean) => Promise<Outcome | void>;
};

export function ConfigToggle({ id, label, help, anchor, checked, disabled, onChange }: Props) {
	const { apply, busy, error, report } = useImmediateChange();
	const pending = useRef<boolean | null>(null);

	useEffect(() => {
		if (disabled || busy || pending.current === null) return;
		const requested = pending.current;
		pending.current = null;
		report(
			{ id, label, anchor, value: requested ? 'on' : 'off', state: checked === requested ? 'applied' : 'failed' },
			'refresh',
		);
	}, [anchor, busy, checked, disabled, id, label, report]);

	function change(value: boolean) {
		void apply({ id, label, value: value ? 'on' : 'off', anchor }, async () => {
			const outcome = await onChange(value);
			if (outcome?.state === 'unconfirmed') pending.current = value;
			return outcome;
		});
	}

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
				<Toggle label={label} checked={checked} disabled={disabled} busy={busy} onChange={change} />
			</div>
		</div>
	);
}
