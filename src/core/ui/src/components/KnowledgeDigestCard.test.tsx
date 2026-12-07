import { describe, test, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { KnowledgeDigestCard } from './KnowledgeDigestCard';
import { api } from '../api';
import type { KbDigest } from '../api';

function digest(p: Partial<KbDigest> = {}): KbDigest {
	return {
		since: 0,
		initialImport: false,
		runs: 1,
		lastRunAt: 1000,
		identified: { identities: 0, events: 0 },
		reattributed: { identities: 0, events: 0 },
		lost: { identities: 0, events: 0 },
		guidanceUpdated: { programs: 0, events: 0 },
		empty: false,
		...p,
	};
}

beforeEach(() => {
	vi.restoreAllMocks();
});

describe('KnowledgeDigestCard', () => {
	test('renders nothing when nothing changed', async () => {
		// The common case by far — a card reading "0 new" on every deploy would be
		// worse than no card.
		vi.spyOn(api, 'getKbDigest').mockResolvedValue(digest({ empty: true }));
		const { container } = render(<KnowledgeDigestCard />);
		await waitFor(() => expect(api.getKbDigest).toHaveBeenCalled());
		expect(container).toBeEmptyDOMElement();
	});

	test('renders nothing when the request fails', async () => {
		vi.spyOn(api, 'getKbDigest').mockRejectedValue(new Error('offline'));
		const { container } = render(<KnowledgeDigestCard />);
		await waitFor(() => expect(api.getKbDigest).toHaveBeenCalled());
		expect(container).toBeEmptyDOMElement();
	});

	// #254: the card reads every bucket, so a body short of any of them used to
	// throw during render and blank the whole dashboard.
	test.each([
		['an array', []],
		['null', null],
		[
			'a digest from a server without guidanceUpdated',
			{ ...digest({ lost: { identities: 1, events: 1 } }), guidanceUpdated: undefined },
		],
		['a bucket with a non-numeric count', digest({ identified: { identities: '3', events: 1 } as never })],
	])('renders nothing when the endpoint answers with %s', async (_, body) => {
		vi.spyOn(api, 'getKbDigest').mockResolvedValue(body as unknown as KbDigest);
		// An uncaught render throw unmounts the root, which also leaves the card
		// "empty" — the sibling is what tells the two apart.
		render(
			<>
				<p>sibling</p>
				<KnowledgeDigestCard />
			</>,
		);
		await waitFor(() => expect(api.getKbDigest).toHaveBeenCalled());
		await act(() => Promise.resolve());
		expect(screen.getByText('sibling')).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
	});

	test('reports newly identified processes in events, not identities alone', async () => {
		vi.spyOn(api, 'getKbDigest').mockResolvedValue(digest({ identified: { identities: 3, events: 1247 } }));
		render(<KnowledgeDigestCard />);

		expect(await screen.findByText(/previously unknown/)).toBeInTheDocument();
		expect(screen.getByText('3')).toBeInTheDocument();
		expect(screen.getByText('1,247')).toBeInTheDocument();
	});

	test('omits categories that did not change', async () => {
		vi.spyOn(api, 'getKbDigest').mockResolvedValue(digest({ identified: { identities: 1, events: 5 } }));
		render(<KnowledgeDigestCard />);

		await screen.findByText(/previously unknown/);
		expect(screen.queryByText(/more specific program/)).not.toBeInTheDocument();
		expect(screen.queryByText(/updated guidance/)).not.toBeInTheDocument();
		expect(screen.queryByText(/no longer/)).not.toBeInTheDocument();
	});

	test('a lost match is shown as a warning, not progress', async () => {
		vi.spyOn(api, 'getKbDigest').mockResolvedValue(digest({ lost: { identities: 2, events: 40 } }));
		const { container } = render(<KnowledgeDigestCard />);

		await screen.findByText(/no longer/);
		expect(container.querySelector('.sw-kbdigest__line--warn')).not.toBeNull();
	});

	test('guidance updates render on their own', async () => {
		vi.spyOn(api, 'getKbDigest').mockResolvedValue(digest({ guidanceUpdated: { programs: 4, events: 88 } }));
		render(<KnowledgeDigestCard />);

		expect(await screen.findByText(/updated guidance/)).toBeInTheDocument();
	});

	test('a reworded program labelling nothing stored omits the event clause', async () => {
		vi.spyOn(api, 'getKbDigest').mockResolvedValue(digest({ guidanceUpdated: { programs: 1, events: 0 } }));
		render(<KnowledgeDigestCard />);

		expect(await screen.findByText(/updated guidance/)).toBeInTheDocument();
		expect(screen.queryByText(/affecting/)).not.toBeInTheDocument();
	});

	test('the initial import gets its own framing', async () => {
		vi.spyOn(api, 'getKbDigest').mockResolvedValue(
			digest({ initialImport: true, identified: { identities: 412, events: 90000 } }),
		);
		render(<KnowledgeDigestCard />);

		expect(await screen.findByText(/has labelled your history/)).toBeInTheDocument();
	});

	test('dismissing hides the card and records it', async () => {
		vi.spyOn(api, 'getKbDigest').mockResolvedValue(digest({ identified: { identities: 1, events: 5 } }));
		const dismiss = vi.spyOn(api, 'dismissKbDigest').mockResolvedValue({ ok: true });
		const { container } = render(<KnowledgeDigestCard />);

		await userEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));

		expect(dismiss).toHaveBeenCalled();
		expect(container).toBeEmptyDOMElement();
	});

	test('singular wording for a single process', async () => {
		vi.spyOn(api, 'getKbDigest').mockResolvedValue(digest({ identified: { identities: 1, events: 1 } }));
		render(<KnowledgeDigestCard />);

		expect(await screen.findByText(/process previously unknown is now identified/)).toBeInTheDocument();
	});
});

test('a failed dismissal keeps the knowledge digest visible', async () => {
	vi.spyOn(api, 'getKbDigest').mockResolvedValue(digest({ identified: { identities: 1, events: 5 } }));
	vi.spyOn(api, 'dismissKbDigest').mockRejectedValueOnce(new Error('offline'));
	render(<KnowledgeDigestCard />);
	await userEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
	expect(await screen.findByRole('alert')).toHaveTextContent('Could not dismiss the knowledge digest');
	expect(screen.getByRole('button', { name: 'Dismiss' })).toBeEnabled();
});
