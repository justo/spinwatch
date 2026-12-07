import type { KbDigest } from '../api';
import { Card } from './ui/Card';
import { CloseButton } from './ui/CloseButton';
import { useKbDigest } from '../hooks/useKbDigest';
import { ActionError } from './ui/RequestError';

// "Since you last looked, we identified 3 processes you were seeing as unknown,
// covering 1,247 events." That moment is the payoff for the whole knowledge
// base, so it gets a card of its own rather than a line on a settings page.
//
// It renders nothing unless something actually changed — see useKbDigest.

function plural(n: number, one: string, many = one + 'es'): string {
	return n === 1 ? one : many;
}

function count(n: number): string {
	return n.toLocaleString();
}

function Line({ tone, children }: { tone: 'good' | 'warn'; children: React.ReactNode }) {
	return (
		<li className={`sw-kbdigest__line sw-kbdigest__line--${tone}`}>
			<span className="sw-kbdigest__dot" aria-hidden="true" />
			<span>{children}</span>
		</li>
	);
}

// Lines are built from the digest rather than rendered unconditionally, so a
// change with only one category reads as one sentence, not three with zeroes.
function lines(digest: KbDigest) {
	const out: React.ReactNode[] = [];

	if (digest.identified.identities > 0) {
		out.push(
			<Line key="identified" tone="good">
				<strong>{count(digest.identified.identities)}</strong>{' '}
				{plural(digest.identified.identities, 'process', 'processes')} previously unknown{' '}
				{digest.identified.identities === 1 ? 'is' : 'are'} now identified, covering{' '}
				<strong className="sw-kbdigest__events">{count(digest.identified.events)}</strong>{' '}
				{plural(digest.identified.events, 'event', 'events')}.
			</Line>,
		);
	}

	if (digest.reattributed.identities > 0) {
		out.push(
			<Line key="reattributed" tone="good">
				<strong>{count(digest.reattributed.identities)}</strong>{' '}
				{plural(digest.reattributed.identities, 'process', 'processes')} matched a more specific program, covering{' '}
				<strong className="sw-kbdigest__events">{count(digest.reattributed.events)}</strong>{' '}
				{plural(digest.reattributed.events, 'event', 'events')}.
			</Line>,
		);
	}

	if (digest.guidanceUpdated.programs > 0) {
		// A reworded program may currently label nothing stored — say so by
		// omitting the clause rather than claiming "affecting 0 events".
		const covers = digest.guidanceUpdated.events > 0;
		out.push(
			<Line key="guidance" tone="good">
				<strong>{count(digest.guidanceUpdated.programs)}</strong>{' '}
				{plural(digest.guidanceUpdated.programs, 'known cause', 'known causes')}{' '}
				{digest.guidanceUpdated.programs === 1 ? 'has' : 'have'} updated guidance
				{covers ? (
					<>
						, affecting <strong className="sw-kbdigest__events">{count(digest.guidanceUpdated.events)}</strong>{' '}
						{plural(digest.guidanceUpdated.events, 'event', 'events')}.
					</>
				) : (
					'.'
				)}
			</Line>,
		);
	}

	// A lost match means a signature was narrowed or removed. Not progress —
	// shown so a regression is visible rather than silent.
	if (digest.lost.identities > 0) {
		out.push(
			<Line key="lost" tone="warn">
				<strong>{count(digest.lost.identities)}</strong> {plural(digest.lost.identities, 'process', 'processes')} no
				longer {digest.lost.identities === 1 ? 'matches' : 'match'} a known program.
			</Line>,
		);
	}

	return out;
}

export function KnowledgeDigestCard() {
	const { digest, dismiss, dismissFailed, dismissing } = useKbDigest();
	if (!digest) return null;

	// The first run matches everything at once. That is an initial import, not
	// news about an upgrade, so it gets its own framing.
	const title = digest.initialImport ? 'Known causes identified' : "What's new in known causes";
	const intro = digest.initialImport
		? 'SpinWatch now recognises common causes of drive activity and has labelled your history.'
		: 'Since you last looked';

	return (
		<Card title={title} accent meta={<CloseButton onClick={dismiss} disabled={dismissing} aria-label="Dismiss" />}>
			<div className="sw-kbdigest">
				{dismissFailed && <ActionError>Could not dismiss the knowledge digest.</ActionError>}
				<p className="sw-kbdigest__intro">{intro}</p>
				<ul className="sw-kbdigest__lines">{lines(digest)}</ul>
			</div>
		</Card>
	);
}
