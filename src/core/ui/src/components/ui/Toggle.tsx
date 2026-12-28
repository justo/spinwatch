interface ToggleProps {
	checked: boolean;
	onChange: (v: boolean) => void;
	disabled?: boolean;
	// Ignores presses while a change is in flight without disabling the switch, which would drop keyboard focus.
	busy?: boolean;
	// The switch renders as a bare button, so without this it reaches a screen
	// reader unnamed. Optional to keep existing call sites compiling.
	label?: string;
}

export function Toggle({ checked, onChange, disabled, busy = false, label }: ToggleProps) {
	return (
		<button
			type="button"
			role="switch"
			aria-checked={checked}
			aria-label={label}
			aria-busy={busy || undefined}
			aria-disabled={busy || undefined}
			disabled={disabled}
			className={'sw-toggle' + (checked ? ' is-on' : '')}
			onClick={() => !busy && onChange(!checked)}
		/>
	);
}
