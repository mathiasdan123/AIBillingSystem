/**
 * Remittance page: a takeback line (CLP02 22) is shown as manual review with
 * the amount taken back and the claim's original payments beside it, and it
 * offers no way to post anything. Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 'u1', practiceId: 1, role: 'admin' }, isAuthenticated: true, isLoading: false, isAdmin: true, hasFinancialAccess: true }),
}));
const mockApiRequest = vi.fn();
vi.mock('@/lib/queryClient', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  apiRequest: (...args: any[]) => mockApiRequest(...args),
}));

import Remittance from '../pages/remittance';

const jsonResponse = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) }) as unknown as Response;

const RECORD = {
  id: 500, practiceId: 1, receivedDate: '2026-11-19', payerName: 'Aetna QA Synthetic', payerId: '60054', checkNumber: 'QA-SYN-1',
  checkDate: '2026-11-18', totalPaymentAmount: '0.00', status: 'pending', processedAt: null, createdAt: '2026-11-19T15:00:00Z', lineItemCount: 1, matchedCount: 1,
};
const TAKEBACK_LINE = {
  id: 40, remittanceId: 500, claimId: 73, patientName: 'Ethan Example', memberId: 'W2', serviceDate: '2026-11-17', cptCode: '97530',
  chargedAmount: '250.00', allowedAmount: null, paidAmount: '-160.00', adjustmentAmount: '0.00', status: 'matched', matchType: 'manual',
  adjustmentReasonCodes: [], remarkCodes: [], claimStatusCode: '22', autoPostedAt: null, postingConfirmed: false, needsReview: true, denialPending: false,
  denialAppliedAt: null, denialError: null,
  reversal: {
    text: 'The payer reversed an earlier payment (takeback). Nothing was posted. Compare it with the original payment, then reverse or adjust the posting by hand.',
    reversalAmount: '-160.00',
    originalPayments: [{ id: 9, paymentDate: '2026-10-02', paymentAmount: '160.00', checkNumber: 'CHK-OLD', payerName: 'Aetna QA Synthetic', reversed: false }],
  },
};

function renderWith(line: any) {
  mockApiRequest.mockImplementation(async (method: string, url: string) => {
    if (url === '/api/remittance/500') return jsonResponse({ ...RECORD, lineItems: [line], rawData: {} });
    if (url.startsWith('/api/remittance?')) return jsonResponse({ data: [RECORD], pagination: { page: 1, limit: 20, total: 1, totalPages: 1, hasMore: false } });
    return jsonResponse([]);
  });
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: 0, queryFn: async ({ queryKey }) => (await mockApiRequest('GET', (queryKey as string[]).join(''))).json() } },
  });
  return render(<QueryClientProvider client={qc}><Remittance /></QueryClientProvider>);
}

beforeEach(() => { vi.clearAllMocks(); });

describe('Remittance takeback line', () => {
  it('shows manual review, the amount taken back and the original payment beside it', async () => {
    renderWith(TAKEBACK_LINE);
    fireEvent.click(await screen.findByRole('button', { name: /view/i }));

    const block = await screen.findByTestId('takeback-review-40');
    expect(block).toHaveTextContent('Takeback: manual review');
    expect(block).toHaveTextContent('Nothing was posted');
    expect(screen.getByTestId('takeback-amount-40')).toHaveTextContent('Taken back:');
    expect(screen.getByTestId('takeback-amount-40')).toHaveTextContent('160.00');
    expect(screen.getByTestId('takeback-original-40')).toHaveTextContent('Original:');
    expect(screen.getByTestId('takeback-original-40')).toHaveTextContent('check CHK-OLD');
    expect(screen.queryByTestId('retry-denial-40')).toBeNull();
    expect(screen.queryByTestId('payment-unconfirmed-40')).toBeNull();
  });

  it('says to match the line first when it has no claim yet, and says so when the claim has no payment', async () => {
    renderWith({ ...TAKEBACK_LINE, claimId: null, status: 'unmatched', needsReview: false, reversal: { ...TAKEBACK_LINE.reversal, originalPayments: null } });
    fireEvent.click(await screen.findByRole('button', { name: /view/i }));
    expect(await screen.findByTestId('takeback-review-40')).toHaveTextContent('Match this line to a claim to see the original payment.');
  });
});
