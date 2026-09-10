import { useEffect, useRef, type ReactNode } from 'react';
import { Button } from './Button';

type Props = {
	open: boolean;
	title: string;
	// Marks the confirm button as destructive and tints the modal's edge. The
	// database card's three operations are the reason this exists.
	danger?: boolean;
	confirmLabel: string;
	// Defaults to "Cancel". A dialog that only shows something reads better with
	// "Close" beside a confirm that is an action rather than an assent.
	cancelLabel?: string;
	// Widens the surface for content that is read rather than agreed to — the
	// sampler output is command output, unreadable at the confirm width.
	wide?: boolean;
	// Blocks confirmation while a prerequisite is unmet (e.g. no file chosen).
	confirmDisabled?: boolean;
	// Set while the operation is running: the modal stays open, both buttons
	// lock, and the confirm label is replaced. Dismissal is disabled too — a
	// database restore must not be abandoned halfway by an Escape keypress.
	busy?: boolean;
	busyLabel?: string;
	onConfirm: () => void;
	onCancel: () => void;
	children: ReactNode;
};

// A focus-trapped confirmation dialog. Built on <dialog> so the browser gives
// us the top layer, the backdrop and inert-ing of the page behind it, rather
// than reimplementing any of that.
export function Modal({
	open,
	title,
	danger,
	confirmLabel,
	cancelLabel,
	confirmDisabled,
	wide,
	busy,
	busyLabel,
	onConfirm,
	onCancel,
	children,
}: Props) {
	const ref = useRef<HTMLDialogElement>(null);

	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		// showModal() is what puts the dialog in the top layer and traps focus;
		// happy-dom implements the open/close state but not the top layer, so the
		// call is guarded for the test environment.
		if (open && !el.open) el.showModal?.();
		if (!open && el.open) el.close?.();
	}, [open]);

	// The dialog's own cancel event covers Escape. While an operation is in
	// flight we swallow it rather than tearing the modal away mid-write.
	function onDialogCancel(e: React.SyntheticEvent<HTMLDialogElement>) {
		e.preventDefault();
		if (!busy) onCancel();
	}

	if (!open) return null;

	return (
		<dialog
			ref={ref}
			className={'sw-modal' + (danger ? ' sw-modal--danger' : '') + (wide ? ' sw-modal--wide' : '')}
			onCancel={onDialogCancel}
			aria-labelledby="sw-modal-title"
		>
			<h2 className="sw-modal__title" id="sw-modal-title">
				{title}
			</h2>
			<div className="sw-modal__body">{children}</div>
			<div className="sw-modal__actions">
				<Button variant="ghost" onClick={onCancel} disabled={busy}>
					{cancelLabel ?? 'Cancel'}
				</Button>
				<Button
					variant="primary"
					className={danger ? 'sw-btn--danger' : undefined}
					onClick={onConfirm}
					disabled={busy || confirmDisabled}
				>
					{busy ? (busyLabel ?? 'Working…') : confirmLabel}
				</Button>
			</div>
		</dialog>
	);
}
