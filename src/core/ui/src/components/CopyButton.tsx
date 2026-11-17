import { useEffect, useState } from 'react';

type State = 'idle' | 'copied' | 'failed';

// The clipboard API needs a secure context, which a NAS served over plain HTTP is not;
// it can also reject in one, so either way the textarea fallback is tried.
export async function copy(text: string): Promise<void> {
	if (navigator.clipboard && window.isSecureContext) {
		try {
			await navigator.clipboard.writeText(text);
			return;
		} catch {
			// fall through to the textarea
		}
	}
	const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	const area = document.createElement('textarea');
	area.value = text;
	area.setAttribute('readonly', '');
	area.style.position = 'fixed';
	area.style.opacity = '0';
	document.body.appendChild(area);
	area.select();
	const ok = document.execCommand('copy');
	area.remove();
	focused?.focus();
	if (!ok) throw new Error('copy refused');
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
	const [state, setState] = useState<State>('idle');
	useEffect(() => {
		if (state === 'idle') return;
		const t = setTimeout(() => setState('idle'), 2000);
		return () => clearTimeout(t);
	}, [state]);
	return (
		<>
			<button
				type="button"
				className="sw-btn sw-btn--ghost sw-copy"
				aria-label={state === 'idle' ? `${label}: ${text.length > 40 ? `${text.slice(0, 40)}…` : text}` : undefined}
				onClick={() =>
					copy(text).then(
						() => setState('copied'),
						() => setState('failed'),
					)
				}
			>
				{state === 'copied' ? 'Copied' : state === 'failed' ? 'Select and copy' : label}
			</button>
			<span role="status" className="sw-visually-hidden">
				{state === 'copied'
					? 'Copied to the clipboard'
					: state === 'failed'
						? 'Copy failed: select the text and copy it'
						: ''}
			</span>
		</>
	);
}
