/**
 * The Outcomes report: the figures the server sent, shown as sent, with the
 * period chosen by the biller.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 'biller-a', practiceId: 1, role: 'billing' }, isAuthenticated: true, isLoading: false }),
}));

import DisputeOutcomes, { type DisputeOutcomesResponse, type OutcomeBucket } from '../pages/dispute-outcomes';
import Disputes from '../pages/disputes';

const bucket = (key: string, label: string, over: Partial<OutcomeBucket> = {}): OutcomeBucket => ({
  key,
  label,
  disputed: { count: 0, amount: 0 },
  notSent: { count: 0, amount: 0 },
  withPayer: { count: 0, amount: 0 },
  answerOverdue: { count: 0, amount: 0 },
  won: { count: 0, amount: 0 },
  partial: { count: 0, amount: 0 },
  lost: { count: 0, amount: 0 },
  resolved: { count: 0, amount: 0 },
  recovered: 0,
  notRecovered: 0,
  winRate: null,
  recoveryRate: null,
  avgDaysToAnswer: null,
  ...over,
});

const FULL: DisputeOutcomesResponse = {
  period: '12m',
  from: '2025-12-05',
  to: '2026-12-05',
  generatedOn: '2026-12-05',
  appealsFiled: 8,
  claimsEscalated: 1,
  totals: bucket('all', 'All disputes', {
    disputed: { count: 7, amount: 1615.5 },
    notSent: { count: 2, amount: 150 },
    withPayer: { count: 2, amount: 225 },
    answerOverdue: { count: 1, amount: 70 },
    won: { count: 1, amount: 1000.5 },
    partial: { count: 1, amount: 180 },
    lost: { count: 1, amount: 60 },
    resolved: { count: 3, amount: 1240.5 },
    recovered: 1130.5,
    notRecovered: 110,
    winRate: 66.7,
    recoveryRate: 91.1,
    avgDaysToAnswer: 23,
  }),
  byPayer: [
    bucket('sample payer b', 'Sample Payer B', {
      disputed: { count: 4, amount: 1200 },
      withPayer: { count: 2, amount: 225 },
      answerOverdue: { count: 1, amount: 70 },
      won: { count: 1, amount: 1000.5 },
      resolved: { count: 1, amount: 1000.5 },
      recovered: 1000.5,
      recoveryRate: 100,
      winRate: 100,
      avgDaysToAnswer: 20,
    }),
    bucket('sample payer a', 'Sample Payer A', { disputed: { count: 3, amount: 415.5 }, notSent: { count: 2, amount: 150 } }),
  ],
  byReason: [
    bucket('authorization', 'Authorization', { disputed: { count: 5, amount: 1400 } }),
    bucket('uncategorized', 'Not categorized', { disputed: { count: 2, amount: 215.5 } }),
  ],
};
const EMPTY: DisputeOutcomesResponse = { ...FULL, appealsFiled: 0, claimsEscalated: 0, totals: bucket('all', 'All disputes'), byPayer: [], byReason: [] };

let responses: Record<string, DisputeOutcomesResponse | Error>;
const requested: string[] = [];

function renderPage(ui = <DisputeOutcomes />) {
  requested.length = 0;
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: 0,
        staleTime: 0,
        queryFn: async ({ queryKey }) => {
          const url = (queryKey as string[]).join('');
          requested.push(url);
          const response = responses[url] ?? responses['*'];
          if (response instanceof Error) throw response;
          return response;
        },
      },
    },
  });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
  responses = { '*': FULL };
});

describe('Dispute outcomes page', () => {
  it('asks for the last 12 months first, and for nothing else', async () => {
    renderPage();
    await screen.findByTestId('outcomes-disputed');
    expect(requested).toEqual(['/api/disputes/outcomes?period=12m']);
    expect(screen.getByTestId('outcomes-period-12m')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('outcomes-range')).toHaveTextContent('Claims first appealed Dec 5, 2025 to Dec 5, 2026');
  });

  it('shows the four headline figures as the server sent them', async () => {
    renderPage();
    expect(await screen.findByTestId('outcomes-disputed')).toHaveTextContent('$1,615.50');
    expect(screen.getByTestId('outcomes-disputed-detail')).toHaveTextContent('7 claims · 1 appealed more than once');
    expect(screen.getByTestId('outcomes-recovered')).toHaveTextContent('$1,130.50');
    expect(screen.getByTestId('outcomes-recovered-detail')).toHaveTextContent('91.1% of the $1,240.50 resolved · 1 won, 1 partly paid');
    expect(screen.getByTestId('outcomes-pending')).toHaveTextContent('$375.00');
    expect(screen.getByTestId('outcomes-pending-detail')).toHaveTextContent('2 with the payer ($225.00) · 2 not yet sent ($150.00)');
    expect(screen.getByTestId('outcomes-overdue')).toHaveTextContent('1 sent more than 30 days ago with no outcome recorded');
    expect(screen.getByTestId('outcomes-lost')).toHaveTextContent('$110.00');
    expect(screen.getByTestId('outcomes-lost-detail')).toHaveTextContent('1 lost · payers answered in 23 days on average');
  });

  it('lists payers and reasons in the order the server sent', async () => {
    renderPage();
    const payers = await screen.findByTestId('outcomes-by-payer');
    const payerRows = within(payers).getAllByTestId(/^outcomes-by-payer-row-/);
    expect(payerRows.map((r) => r.getAttribute('data-testid'))).toEqual(['outcomes-by-payer-row-sample payer b', 'outcomes-by-payer-row-sample payer a']);
    expect(payerRows[0]).toHaveTextContent('Sample Payer B');
    expect(payerRows[0]).toHaveTextContent('$1,200.00');
    expect(payerRows[0]).toHaveTextContent('4 claims');
    expect(payerRows[0]).toHaveTextContent('1 over 30 days');
    expect(payerRows[0]).toHaveTextContent('$1,000.50');
    expect(payerRows[0]).toHaveTextContent('100%');
    const reasons = screen.getByTestId('outcomes-by-reason');
    expect(within(reasons).getAllByTestId(/^outcomes-by-reason-row-/).map((r) => r.textContent)).toEqual([
      expect.stringContaining('Authorization'),
      expect.stringContaining('Not categorized'),
    ]);
  });

  it('shows a dash, not a zero or a rate, where nothing has been resolved', async () => {
    renderPage();
    const row = await screen.findByTestId('outcomes-by-payer-row-sample payer a');
    const cells = within(row).getAllByRole('cell').map((c) => c.textContent);
    // payer, disputed, not sent, with payer, won, partly paid, lost, recovered, not recovered, rate, days
    expect(cells.slice(2)).toEqual(['2', '—', '—', '—', '—', '—', '—', '—', '—']);
    expect(row).not.toHaveTextContent('$0.00');
    expect(row).not.toHaveTextContent('0%');
  });

  it('asks again when the period changes', async () => {
    responses = { '/api/disputes/outcomes?period=12m': FULL, '/api/disputes/outcomes?period=all': { ...FULL, period: 'all', from: null } };
    renderPage();
    await screen.findByTestId('outcomes-disputed');
    fireEvent.click(screen.getByTestId('outcomes-period-all'));
    await waitFor(() => expect(screen.getByTestId('outcomes-range')).toHaveTextContent('Every claim appealed, to Dec 5, 2026'));
    expect(requested).toEqual(['/api/disputes/outcomes?period=12m', '/api/disputes/outcomes?period=all']);
    expect(screen.getByTestId('outcomes-period-all')).toHaveAttribute('aria-pressed', 'true');
  });

  it('says so when nothing was appealed, and still lets the period be changed', async () => {
    responses = { '*': EMPTY };
    renderPage();
    expect(await screen.findByTestId('outcomes-empty')).toHaveTextContent('No claims were appealed in this period.');
    expect(screen.queryByTestId('outcomes-by-payer')).toBeNull();
    expect(screen.getByTestId('outcomes-period-90d')).toBeInTheDocument();
  });

  it('says there is no outcome yet rather than showing a rate', async () => {
    responses = { '*': { ...FULL, totals: bucket('all', 'All disputes', { disputed: { count: 2, amount: 300 }, withPayer: { count: 2, amount: 300 } }) } };
    renderPage();
    expect(await screen.findByTestId('outcomes-recovered-detail')).toHaveTextContent('No outcome recorded yet');
    expect(screen.getByTestId('outcomes-lost-detail')).toHaveTextContent('No outcome recorded yet');
    expect(screen.queryByTestId('outcomes-overdue')).toBeNull();
  });

  it('shows an error with a retry instead of an empty report', async () => {
    responses = { '*': new Error('boom') };
    renderPage();
    expect(await screen.findByText('Failed to load dispute outcomes')).toBeInTheDocument();
    expect(screen.queryByTestId('outcomes-empty')).toBeNull();
  });

  it('says how the figures are counted and what is left out', async () => {
    renderPage();
    const note = await screen.findByTestId('outcomes-how-counted');
    expect(note).toHaveTextContent('counted once, in the state of its latest appeal');
    expect(note).toHaveTextContent('Underpayments and takebacks have no recorded outcome yet and are not included.');
  });

  it('uses accuracy wording only', async () => {
    renderPage();
    await screen.findByTestId('outcomes-disputed');
    expect(document.body.textContent).not.toMatch(/optimi[sz]|maximi[sz]/i);
  });
});

describe('the Disputes page', () => {
  it('links to the outcomes report', async () => {
    responses = { '*': { generatedOn: '2026-12-05', summary: { total: 0, totalAmount: 0, byKind: { denial: { count: 0, amount: 0 }, underpayment: { count: 0, amount: 0 }, takeback: { count: 0, amount: 0 } }, likelyNotDispute: { count: 0, amount: 0 }, deadlinePassed: 0, deadlineSoon: 0, noDeadline: 0, draftsNotReady: 0 }, items: [] } as any };
    renderPage(<Disputes />);
    expect(await screen.findByTestId('link-dispute-outcomes')).toHaveAttribute('href', '/disputes/outcomes');
  });
});
