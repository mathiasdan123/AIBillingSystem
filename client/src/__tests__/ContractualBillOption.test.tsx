/**
 * The opt-in to bill the patient part of a contractual adjustment (CO-45):
 * hidden unless the claim has one, off until ticked, the warning always shown
 * with the form, and nothing sent until an amount, the confirmation and a
 * reason are all given. Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const toast = vi.fn();
let role = 'billing';
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 'u1', practiceId: 1, role }, isAuthenticated: true, isLoading: false }),
}));
const mockApiRequest = vi.fn();
vi.mock('@/lib/queryClient', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  apiRequest: (...args: any[]) => mockApiRequest(...args),
}));

import ContractualBillOption from '../components/ContractualBillOption';

const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;
const WARNING = 'Billing a patient for a contractual adjustment can be prohibited for in-network claims, and may breach your payer contract or state law. Only continue if you have confirmed it is allowed for this payer and plan.';
const ELIGIBLE = { claimId: 7, eligible: true, adjustmentAmount: '99.00', billedAmount: '0.00', remainingAmount: '99.00', warning: WARNING };

let current: any;
const posts: any[] = [];

function renderOption(claimStatus: string | null = 'partial') {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, staleTime: 0, queryFn: async ({ queryKey }) => (await mockApiRequest('GET', (queryKey as string[]).join(''))).json() },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ContractualBillOption claimId={7} claimStatus={claimStatus} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  posts.length = 0;
  role = 'billing';
  current = ELIGIBLE;
  mockApiRequest.mockImplementation(async (method: string, url: string, body?: any) => {
    if (method === 'GET' && url === '/api/claims/7/contractual-bill') return json(current);
    if (method === 'POST' && url === '/api/claims/7/contractual-bill') { posts.push(body); return json({ message: 'The patient was billed.' }); }
    return json({});
  });
});

describe('ContractualBillOption', () => {
  it('is off by default: the box is unticked and neither the form nor a request to bill exists', async () => {
    renderOption();
    const toggle = await screen.findByTestId('contractual-bill-toggle');
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByTestId('contractual-bill-form')).toBeNull();
    expect(screen.getByTestId('contractual-bill-option')).toHaveTextContent('99.00');
    expect(posts).toHaveLength(0);
  });

  it('ticking it shows the warning at once; the button stays disabled until amount, confirmation and reason are given', async () => {
    renderOption();
    fireEvent.click(await screen.findByTestId('contractual-bill-toggle'));

    expect(screen.getByTestId('contractual-bill-warning')).toHaveTextContent(/can be prohibited for in-network claims/);
    const submit = screen.getByTestId('contractual-bill-submit');
    expect(submit).toBeDisabled();

    fireEvent.change(screen.getByTestId('contractual-bill-amount'), { target: { value: '5' } });
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByTestId('contractual-bill-confirm'));
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByTestId('contractual-bill-note'), { target: { value: 'Agreed with the patient.' } });
    expect(submit).toBeEnabled();

    fireEvent.click(submit);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ amount: 5, acknowledgeWarning: true, note: 'Agreed with the patient.' });
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Patient billed' })));
  });

  it('an amount above what is available is refused on screen and cannot be sent', async () => {
    renderOption();
    fireEvent.click(await screen.findByTestId('contractual-bill-toggle'));
    fireEvent.change(screen.getByTestId('contractual-bill-amount'), { target: { value: '100' } });
    fireEvent.click(screen.getByTestId('contractual-bill-confirm'));
    fireEvent.change(screen.getByTestId('contractual-bill-note'), { target: { value: 'Agreed with the patient.' } });
    expect(screen.getByTestId('contractual-bill-amount-error')).toHaveTextContent('up to 99.00');
    expect(screen.getByTestId('contractual-bill-submit')).toBeDisabled();
  });

  it('unticking clears the form', async () => {
    renderOption();
    const toggle = await screen.findByTestId('contractual-bill-toggle');
    fireEvent.click(toggle);
    fireEvent.change(screen.getByTestId('contractual-bill-amount'), { target: { value: '5' } });
    fireEvent.click(toggle);
    expect(screen.queryByTestId('contractual-bill-form')).toBeNull();
    fireEvent.click(toggle);
    expect((screen.getByTestId('contractual-bill-amount') as HTMLInputElement).value).toBe('');
  });

  it('shows nothing when the claim has no CO-45 adjustment to bill from', async () => {
    current = { ...ELIGIBLE, eligible: false };
    const { container } = renderOption();
    await waitFor(() => expect(mockApiRequest).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it('a therapist, or a claim that is not paid or partial, sees nothing and sends no request', async () => {
    role = 'therapist';
    const first = renderOption();
    await new Promise((r) => setTimeout(r, 20));
    expect(first.container).toBeEmptyDOMElement();
    first.unmount();
    role = 'billing';
    const second = renderOption('denied');
    await new Promise((r) => setTimeout(r, 20));
    expect(second.container).toBeEmptyDOMElement();
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});
