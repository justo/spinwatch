interface ToggleProps {
	checked: boolean;
	onChange: (v: boolean) => void;
	disabled?: boolean;
	// The switch renders as a bare button, so without this it reaches a screen
	// reader unnamed. Optional to keep existing call sites compiling.
	label?: string;
}

export function Toggle({ checked, onChange, disabled, label }: ToggleProps) {
	return (
		<button
			type="button"
			role="switch"
			aria-checked={checked}
			aria-label={label}
			disabled={disabled}
			className={'sw-toggle' + (checked ? ' is-on' : '')}
			onClick={() => onChange(!checked)}
		/>
	);
}
