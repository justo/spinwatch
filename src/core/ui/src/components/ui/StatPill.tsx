import type { ReactNode } from 'react';

type Tone = 'ok' | 'warn' | 'alert';

interface StatPillProps {
	label: string;
	value: ReactNode;
	unit?: string;
	tone?: Tone;
	note?: ReactNode;
	/** The value leans on typical-drive figures: italic, as on the Power page. */
	estimated?: boolean;
}

export function StatPill({ label, value, unit, tone, note, estimated }: StatPillProps) {
	return (
		<div className={'sw-statpill' + (estimated ? ' is-estimated' : '')}>
			<div className="eyebrow">{label}</div>
			<div className="sw-statpill-val">
				<span className={'sw-num' + (tone ? ' sw-num--' + tone : '')}>{value}</span>
				{unit && <span className="sw-unit">{unit}</span>}
			</div>
			{note && <div className="sw-statpill-note">{note}</div>}
		</div>
	);
}
