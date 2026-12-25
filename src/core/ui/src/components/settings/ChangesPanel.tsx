import type { ReactNode, Ref } from 'react';
import { Link } from 'react-router';
import type { KeyState } from '../PlatformCard';
import { Button } from '../ui/Button';
import { CloseButton } from '../ui/CloseButton';
import { ActionError } from '../ui/RequestError';
import { CheckIcon, WarningIcon } from '../ui/StatusIcons';
import type { VisitChange } from './changes';
import { formatNumber, NUMBER_SETTINGS, numberHint } from './numberSettings';
import type { UnsavedEdit } from './useSettingsConfig';

const count = (n: number) => `${n} change${n === 1 ? '' : 's'}`;

const STATE_TEXT: Record<VisitChange['state'], string> = {
	applying: 'applying…',
	saved: 'saved',
	applied: 'applied',
	waiting: 'saved, not applied yet',
	failed: 'not applied',
	unconfirmed: 'could not confirm',
};

const MARKS: Partial<Record<VisitChange['state'], ReactNode>> = {
	saved: <CheckIcon size={11} />,
	applied: <CheckIcon size={11} />,
	failed: <WarningIcon size={12} />,
	unconfirmed: <WarningIcon size={12} />,
};

function Item({
	tone,
	mark,
	anchor,
	label,
	children,
}: {
	tone: string;
	mark?: ReactNode;
	anchor: string;
	label: string;
	children: ReactNode;
}) {
	return (
		<li className={`sw-chg__item is-${tone}`}>
			<span className="sw-chg__mark" aria-hidden="true">
				{mark ?? <span className="sw-chg__dot" />}
			</span>
			<span className="sw-chg__text">
				<Link className="sw-chg__name" to={{ hash: anchor }} replace>
					{label}
				</Link>{' '}
				<span className="sw-chg__value">{children}</span>
			</span>
		</li>
	);
}

type Props = {
	unsaved: UnsavedEdit[];
	keyState: KeyState;
	saving: boolean;
	/** Enter was pressed while another section had edits, so nothing was saved. */
	heldBack?: boolean;
	saveError: string | null;
	/** How many edits the last Save wrote, until something else changes. */
	lastSaved: number | null;
	changes: VisitChange[];
	onSave: () => void;
	onDiscard: () => void;
	onClear: () => void;
	ref?: Ref<HTMLElement>;
};

export function ChangesPanel({
	unsaved,
	keyState,
	saving,
	heldBack = false,
	saveError,
	lastSaved,
	changes,
	onSave,
	onDiscard,
	onClear,
	ref,
}: Props) {
	const keyPending = keyState !== 'idle';
	const pending = unsaved.length > 0 || keyPending;
	const numberStatus = saving
		? 'Saving…'
		: unsaved.length > 0
			? `${unsaved.length} unsaved ${keyPending ? 'number' : 'change'}${unsaved.length === 1 ? '' : 's'}`
			: null;
	const keyStatus = keyState === 'testing' ? 'Testing TrueNAS connection…' : 'Unsaved TrueNAS connection';
	const headline =
		numberStatus ?? (keyPending ? keyStatus : lastSaved ? `Saved ${count(lastSaved)}` : 'No unsaved changes');

	return (
		<section
			ref={ref}
			tabIndex={-1}
			aria-label="Changes"
			className={'sw-chg' + (pending ? ' is-pending' : changes.length === 0 ? ' is-idle' : '')}
		>
			<div className="sw-chg__head">
				<div role="status">
					<p className="sw-chg__headline">
						{headline}
						{numberStatus && keyPending && <span className="sw-visually-hidden"> · {keyStatus}</span>}
					</p>
					{heldBack && (
						<p className="sw-chg__held">
							Not saved yet: some changes are in other sections. Check the list, then press Save.
						</p>
					)}
				</div>
				{!pending && changes.length > 0 && <CloseButton aria-label="Clear list" onClick={onClear} />}
			</div>

			{unsaved.length > 0 && (
				<>
					<ul className="sw-chg__list" aria-label="Unsaved">
						{unsaved.map(({ key, from, to, valid }) => (
							<Item key={key} tone={valid ? 'unsaved' : 'failed'} anchor={key} label={NUMBER_SETTINGS[key].label}>
								{!valid
									? numberHint(key)
									: from === null
										? formatNumber(key, to)
										: `${formatNumber(key, from)} → ${formatNumber(key, to)}`}
							</Item>
						))}
					</ul>
					{saveError && <ActionError className="sw-chg__error">{saveError}</ActionError>}
					<div className="sw-chg__actions">
						<Button variant="primary" onClick={onSave} aria-disabled={saving || undefined}>
							{saving ? 'Saving…' : `Save ${count(unsaved.length)}`}
						</Button>
						<Button variant="ghost" onClick={onDiscard} aria-disabled={saving || undefined}>
							Discard
						</Button>
					</div>
				</>
			)}

			{keyState === 'testing' && numberStatus && <p className="sw-chg__key">{keyStatus}</p>}
			{keyState === 'unsaved' && (
				<p className="sw-chg__key">
					Save the <Link to={{ hash: 'platform-key' }}>TrueNAS connection</Link> separately. Leaving Settings discards
					these credentials.
				</p>
			)}

			{changes.length > 0 && (
				<div className="sw-chg__visit">
					<div className="eyebrow" id="sw-chg-visit">
						Changed this visit
					</div>
					<ul className="sw-chg__list" aria-labelledby="sw-chg-visit">
						{changes.map(c => (
							<Item
								key={c.id}
								tone={c.state === 'unconfirmed' ? 'failed' : c.state}
								mark={MARKS[c.state]}
								anchor={c.anchor}
								label={c.label}
							>
								{c.value} · {STATE_TEXT[c.state]}
								{c.note && ` (${c.note})`}
							</Item>
						))}
					</ul>
				</div>
			)}

			{!pending && changes.length === 0 && (
				<p className="sw-chg__rule">Switches apply immediately. Numbers wait here until you save them.</p>
			)}
		</section>
	);
}
