/**
 * The Disputes page: one list of what is open with payers, read from
 * GET /api/disputes/queue. The page shows what the server sends, in the
 * server's order; it decides nothing about verdicts, amounts or deadlines.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 'biller-a', practiceId: 1, role: 'billing' }, isAuthenticated: true, isLoading: false, isAdmin: false, hasFinancialAccess: true }),
}));
vi.mock('wouter', () => ({
  Link: ({ children, href, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
  useLocation: () => ['/disputes', vi.fn()],
}));

import Disputes, { describeDaysToDeadline, type DisputeItem, type DisputeQueueResponse } from '../pages/disputes';

function item(followUpId: number, extra: Partial<DisputeItem> = {}): DisputeItem {
  return {
    id: `followup-${followUpId}`,
    kind: 'denial',
    followUpId,
    followUpType: 'denial_appeal',
    claimId: 100 + followUpId,
    claimNumber: `CLM-${100 + followUpId}`,
    claimStatus: 'denied',
    patientName: `Sample Patient ${followUpId}`,
    payerName: 'Sample Payer',
    amount: 150,
    amountBasis: 'billed',
    verdict: null,
    likelyNotDispute: false,
    nextStep: 'Read the denial reason and decide: correct and resend, or appeal.',
    appeal: null,
    deadline: null,
    deadlineBasis: null,
    deadlineEstimated: false,
    daysToDeadline: null,
    deadlinePassed: false,
    taskDueDate: null,
    taskOverdue: false,
    priority: 'high',
    snoozedUntil: null,
    ...extra,
  };
}

function queue(items: DisputeItem[], summary: Partial<DisputeQueueResponse['summary']> = {}): DisputeQueueResponse {
  const inDispute = items.filter((i) => !i.likelyNotDispute);
  const count = (kind: string) => inDispute.filter((i) => i.kind === kind);
  const sum = (rows: DisputeItem[]) => rows.reduce((total, i) => total + i.amount, 0);
  return {
    generatedOn: '2026-12-05',
    summary: {
      total: inDispute.length,
      totalAmount: sum(inDispute),
      byKind: {
        denial: { count: count('denial').length, amount: sum(count('denial')) },
        underpayment: { count: count('underpayment').length, amount: sum(count('underpayment')) },
        takeback: { count: count('takeback').length, amount: sum(count('takeback')) },
      },
      likelyNotDispute: { count: items.length - inDispute.length, amount: sum(items.filter((i) => i.likelyNotDispute)) },
      deadlinePassed: 0,
      deadlineSoon: 0,
      noDeadline: 0,
      draftsNotReady: 0,
      ...summary,
    },
    items,
  };
}

const requested: string[] = [];
let response: DisputeQueueResponse | Error;

function renderPage() {
  requested.length = 0;
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: 0,
        staleTime: 0,
        queryFn: async ({ queryKey }) => {
          requested.push((queryKey as string[]).join(''));
          if (response instanceof Error) throw response;
          return response;
        },
      },
    },
  });
  return render(
    <QueryClientProvider client={qc}>
      <Disputes />
    </QueryClientProvider>,
  );
}

const rowIds = (container: HTMLElement | Document = document) =>
  Array.from(container.querySelectorAll('[data-testid^="dispute-row-"]')).map((el) => el.getAttribute('data-testid'));

beforeEach(() => {
  response = queue([]);
});

describe('describeDaysToDeadline', () => {
  it('reads as a person would say it', () => {
    expect(describeDaysToDeadline(41)).toBe('in 41 days');
    expect(describeDaysToDeadline(1)).toBe('tomorrow');
    expect(describeDaysToDeadline(0)).toBe('today');
    expect(describeDaysToDeadline(-1)).toBe('yesterday');
    expect(describeDaysToDeadline(-4)).toBe('4 days ago');
  });
});

describe('Disputes page', () => {
  it('reads the queue from the dispute route and nothing else', async () => {
    response = queue([item(1)]);
    renderPage();
    await screen.findByTestId('dispute-row-1');
    expect(requested).toEqual(['/api/disputes/queue']);
  });

  it('says so when nothing is open', async () => {
    renderPage();
    expect(await screen.findByTestId('disputes-empty')).toHaveTextContent('Nothing is open with a payer.');
    expect(screen.getByTestId('disputes-total-amount')).toHaveTextContent('$0.00');
    expect(screen.queryByTestId('disputes-to-confirm')).toBeNull();
  });

  it('shows an error state with a retry instead of an empty list', async () => {
    response = new Error('boom');
    renderPage();
    expect(await screen.findByText(/Failed to load the dispute queue/)).toBeInTheDocument();
    expect(screen.queryByTestId('disputes-empty')).toBeNull();
  });

  it('keeps the order the server sent', async () => {
    response = queue([item(3), item(1), item(2)]);
    renderPage();
    await screen.findByTestId('dispute-row-3');
    expect(rowIds()).toEqual(['dispute-row-3', 'dispute-row-1', 'dispute-row-2']);
  });

  it('shows the verdict with its codes, the amount with what it is, and the next step', async () => {
    response = queue([
      item(1, {
        amount: 1216.5,
        amountBasis: 'appealed',
        verdict: { verdict: 'appeal_candidate', label: 'Appeal candidate', codes: ['CO-50', 'CO-197'], setByBiller: true },
        nextStep: 'Review appeal #9 and send it by 2027-01-15.',
      }),
    ]);
    renderPage();
    const row = await screen.findByTestId('dispute-row-1');
    expect(row).toHaveTextContent('Appeal candidate');
    expect(row).toHaveTextContent('CO-50, CO-197 · set by a biller');
    expect(row).toHaveTextContent('$1,216.50');
    expect(row).toHaveTextContent('under appeal');
    expect(row).toHaveTextContent('Review appeal #9 and send it by 2027-01-15.');
    expect(row).toHaveTextContent('Sample Patient 1');
    expect(row).toHaveTextContent('Sample Payer');
  });

  it('shows a takeback with the amount the payer took back and no filing deadline', async () => {
    response = queue([
      item(4, {
        kind: 'takeback',
        amount: 160,
        amountBasis: 'taken_back',
        verdict: { verdict: 'takeback', label: 'Takeback', codes: ['CO-45'], setByBiller: false },
        nextStep: 'The payer reversed $160.00 on 2026-12-01. Compare the reversal with the original payment and the reason codes.',
        appeal: null,
        deadline: null,
        deadlineBasis: null,
        daysToDeadline: null,
      }),
    ]);
    renderPage();
    const row = await screen.findByTestId('dispute-row-4');
    expect(row).toHaveTextContent('Takeback');
    expect(row).toHaveTextContent('CO-45');
    expect(row).toHaveTextContent('$160.00');
    expect(row).toHaveTextContent('taken back');
    expect(row).toHaveTextContent('The payer reversed $160.00 on 2026-12-01.');
    expect(row).not.toHaveTextContent('set by a biller');
    expect(screen.queryByTestId('dispute-appeal-link-4')).toBeNull();
  });

  it('shows the filing deadline with how it was arrived at, and marks an estimate', async () => {
    response = queue([
      item(1, {
        appeal: { id: 9, status: 'ready', level: 'initial', readinessIssueCount: 0 },
        deadline: '2027-01-15',
        deadlineBasis: 'Denial date + 60 days (payer plan appeal rights)',
        daysToDeadline: 41,
      }),
      item(2, {
        appeal: { id: 10, status: 'draft', level: 'initial', readinessIssueCount: 2 },
        deadline: '2026-12-01',
        deadlineBasis: 'Estimated: 180 days from creation — no denial date recorded; verify with payer',
        deadlineEstimated: true,
        daysToDeadline: -4,
        deadlinePassed: true,
      }),
    ]);
    renderPage();
    const first = await screen.findByTestId('dispute-deadline-1');
    expect(first).toHaveTextContent('Jan 15, 2027');
    expect(first).toHaveTextContent('Due in 41 days');
    expect(first).toHaveTextContent('Denial date + 60 days (payer plan appeal rights)');
    expect(first).not.toHaveTextContent('estimate');

    const second = screen.getByTestId('dispute-deadline-2');
    expect(second).toHaveTextContent('Dec 1, 2026');
    expect(second).toHaveTextContent('Passed 4 days ago');
    expect(second).toHaveTextContent('estimate');
  });

  it('never presents the task day as a payer deadline', async () => {
    response = queue([item(1, { taskDueDate: '2026-12-01', taskOverdue: true })]);
    renderPage();
    const cell = await screen.findByTestId('dispute-deadline-1');
    expect(cell).toHaveTextContent('No filing deadline on record');
    expect(cell).toHaveTextContent('Task day Dec 1, 2026 (passed)');
  });

  it('says the appeal is with the payer once it has been sent', async () => {
    response = queue([item(1, { claimStatus: 'appeal', appeal: { id: 9, status: 'submitted', level: 'initial', readinessIssueCount: 0 } })]);
    renderPage();
    expect(await screen.findByTestId('dispute-deadline-1')).toHaveTextContent('With the payer');
  });

  it('links the claim, and the appeal when there is one', async () => {
    response = queue([item(1, { appeal: { id: 9, status: 'ready', level: 'initial', readinessIssueCount: 0 } }), item(2)]);
    renderPage();
    expect(await screen.findByTestId('dispute-claim-link-1')).toHaveAttribute('href', '/claims?claimId=101');
    expect(screen.getByTestId('dispute-appeal-link-1')).toHaveAttribute('href', '/appeals?appealId=9');
    expect(screen.queryByTestId('dispute-appeal-link-2')).toBeNull();
    expect(within(screen.getByTestId('dispute-row-2')).getByText('Open claim')).toHaveAttribute('href', '/claims?claimId=102');
  });

  it('shows the summary figures the server sent', async () => {
    response = queue(
      [item(1, { amount: 100.25 }), item(2, { kind: 'underpayment', amount: 24.5, amountBasis: 'underpaid' }), item(3, { kind: 'takeback', amount: 80 })],
      { deadlinePassed: 2, deadlineSoon: 3, noDeadline: 4, draftsNotReady: 1 },
    );
    renderPage();
    expect(await screen.findByTestId('disputes-total-amount')).toHaveTextContent('$204.75');
    expect(screen.getByTestId('disputes-by-kind')).toHaveTextContent('1 denial · 1 underpayment · 1 takeback');
    expect(screen.getByTestId('disputes-deadline-passed')).toHaveTextContent('2');
    expect(screen.getByTestId('disputes-deadline-soon')).toHaveTextContent('3');
    expect(screen.getByTestId('disputes-no-deadline')).toHaveTextContent('4');
    expect(screen.getByTestId('disputes-drafts-not-ready')).toHaveTextContent('1 appeal draft not yet ready to send');
  });

  it('filters by type without asking the server again', async () => {
    response = queue([item(1), item(2, { kind: 'underpayment', amountBasis: 'underpaid' }), item(3, { kind: 'takeback' })]);
    renderPage();
    await screen.findByTestId('dispute-row-1');
    expect(screen.getByTestId('dispute-filter-all')).toHaveTextContent('All (3)');
    expect(screen.getByTestId('dispute-filter-underpayment')).toHaveTextContent('Underpayments (1)');

    fireEvent.click(screen.getByTestId('dispute-filter-underpayment'));
    expect(rowIds()).toEqual(['dispute-row-2']);
    fireEvent.click(screen.getByTestId('dispute-filter-takeback'));
    expect(rowIds()).toEqual(['dispute-row-3']);
    fireEvent.click(screen.getByTestId('dispute-filter-all'));
    expect(rowIds()).toHaveLength(3);
    expect(requested).toEqual(['/api/disputes/queue']);
  });

  it('says which type has nothing open', async () => {
    response = queue([item(1)]);
    renderPage();
    await screen.findByTestId('dispute-row-1');
    fireEvent.click(screen.getByTestId('dispute-filter-takeback'));
    expect(screen.getByTestId('disputes-empty')).toHaveTextContent('No takebacks are open.');
  });

  it('lists denials the verdict says to confirm and close apart from the disputes, and out of the total', async () => {
    response = queue([
      item(1, { amount: 80 }),
      item(2, {
        amount: 150,
        likelyNotDispute: true,
        verdict: { verdict: 'duplicate', label: 'Duplicate', codes: ['CO-18'], setByBiller: false },
        nextStep: 'Confirm the original claim was processed. If it was, close this one. No appeal draft was prepared.',
      }),
    ]);
    renderPage();
    const section = await screen.findByTestId('disputes-to-confirm');
    expect(rowIds(section)).toEqual(['dispute-row-2']);
    expect(section).toHaveTextContent('1 denial ($150.00)');
    expect(section).toHaveTextContent('not counted in the dispute total');
    expect(screen.getByTestId('disputes-total-amount')).toHaveTextContent('$80.00');
    expect(screen.getByTestId('dispute-filter-all')).toHaveTextContent('All (1)');
    // Filtering the disputes leaves the confirm-and-close list in place.
    fireEvent.click(screen.getByTestId('dispute-filter-underpayment'));
    expect(rowIds(screen.getByTestId('disputes-to-confirm'))).toEqual(['dispute-row-2']);
  });

  it('shows a snoozed task as snoozed rather than hiding the dispute', async () => {
    response = queue([item(1, { snoozedUntil: '2026-12-10T00:00:00.000Z' })]);
    renderPage();
    expect(await screen.findByTestId('dispute-row-1')).toHaveTextContent('Snoozed to Dec 10, 2026');
  });
});
