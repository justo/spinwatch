import { useEffect, useRef, type ReactNode } from 'react';
import { Button } from './Button';

type Props = {
	open: boolean;
	title: string;
	// Marks the confirm button as destructive and tints the modal's edge. The
	// database card's three operations are the reason this exists.
	danger?: boolean;
	className?: string;
	confirmLabel: string;
	// Blocks confirmation while a prerequisite is unmet (e.g. no file chosen).
	confirmDisabled?: boolean;
	// Set while the operation is running: the modal stays open, both buttons
	// lock, and the confirm label is replaced. Dismissal is disabled too — a
	// database restore must not be abandoned halfway by an Escape keypress.
	busy?: boolean;
	busyLabel?: string;
	// For a modal that only informs: the confirm button alone closes it.
	hideCancel?: boolean;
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
	className,
	confirmLabel,
	confirmDisabled,
	busy,
	busyLabel,
	hideCancel,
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
	}, [open]);

	function dismissInfo(action: () => void) {
		// Native close restores focus while the dialog is still in the document.
		ref.current?.close();
		action();
	}

	// The dialog's own cancel event covers Escape. While an operation is in
	// flight we swallow it rather than tearing the modal away mid-write.
	function onDialogCancel(e: React.SyntheticEvent<HTMLDialogElement>) {
		e.preventDefault();
		if (busy) return;
		if (hideCancel) dismissInfo(onCancel);
		else onCancel();
	}

	if (!open) return null;

	return (
		<dialog
			ref={ref}
			className={['sw-modal', danger && 'sw-modal--danger', className].filter(Boolean).join(' ')}
			onCancel={onDialogCancel}
			aria-labelledby="sw-modal-title"
		>
			<h2 className="sw-modal__title" id="sw-modal-title">
				{title}
			</h2>
			<div className="sw-modal__body">{children}</div>
			<div className="sw-modal__actions">
				{!hideCancel && (
					<Button variant="ghost" onClick={onCancel} disabled={busy}>
						Cancel
					</Button>
				)}
				<Button
					variant="primary"
					className={danger ? 'sw-btn--danger' : undefined}
					onClick={hideCancel ? () => dismissInfo(onConfirm) : onConfirm}
					disabled={busy || confirmDisabled}
				>
					{busy ? (busyLabel ?? 'Working…') : confirmLabel}
				</Button>
			</div>
		</dialog>
	);
}
