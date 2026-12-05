/**
 * The denial triage card on a denied claim: shows the verdict and the
 * suggested next step, and lets an admin or billing user set a different
 * verdict with a reason. Synthetic data only.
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

import DenialTriageCard from '../components/DenialTriageCard';

const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

const CHOICES = [
  { verdict: 'appeal_candidate', label: 'Appeal candidate' },
  { verdict: 'correct_and_resend', label: 'Correct and resend' },
  { verdict: 'coverage', label: 'Coverage or other payer' },
  { verdict: 'duplicate', label: 'Duplicate' },
  { verdict: 'patient_responsibility', label: 'Patient responsibility' },
];
const DUPLICATE = {
  claimId: 7,
  claimStatus: 'denied',
  triage: {
    verdict: 'duplicate', label: 'Duplicate', codes: ['CO-18'], mixed: false, recorded: true, setByBiller: false, note: null,
    nextStep: 'Confirm the original claim was processed. If it was, close this one. No appeal draft was prepared.',
  },
  choices: CHOICES,
};
const SET_BY_BILLER = {
  ...DUPLICATE,
  triage: {
    verdict: 'appeal_candidate', label: 'Appeal candidate', codes: ['CO-18'], mixed: false, recorded: true, setByBiller: true,
    note: 'Original was never processed.',
    nextStep: 'Create the appeal from the claim, review the letter and decide whether to send it.',
  },
};

let current: any;

function renderCard(claimStatus: string | null = 'denied') {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: 0,
        staleTime: 0,
        queryFn: async ({ queryKey }) => (await mockApiRequest('GET', (queryKey as string[]).join(''))).json(),
      },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <DenialTriageCard claimId={7} claimStatus={claimStatus} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  role = 'billing';
  current = DUPLICATE;
  mockApiRequest.mockImplementation(async (method: string, url: string, body?: any) => {
    if (method === 'GET' && url === '/api/claims/7/triage') return json(current);
    if (method === 'POST' && url === '/api/claims/7/triage') {
      current = SET_BY_BILLER;
      return json({ ...SET_BY_BILLER, message: 'Verdict set to "Appeal candidate". Nothing was sent to the payer.', sent: body });
    }
    return json({});
  });
});

describe('DenialTriageCard', () => {
  it('shows the verdict, the codes, where it came from and the suggested next step', async () => {
    renderCard();
    expect(await screen.findByTestId('denial-triage-verdict')).toHaveTextContent('Duplicate');
    expect(screen.getByTestId('denial-triage-codes')).toHaveTextContent('CO-18');
    expect(screen.getByTestId('denial-triage-source')).toHaveTextContent('Suggested by the rule table');
    expect(screen.getByTestId('denial-triage-next-step')).toHaveTextContent('Confirm the original claim was processed.');
    expect(screen.getByText(/You decide how to handle the denial/)).toBeInTheDocument();
    expect(screen.queryByTestId('denial-triage-note')).toBeNull();
  });

  it('asks nothing and shows nothing for a claim that is not denied', async () => {
    const { container } = renderCard('submitted');
    await new Promise((r) => setTimeout(r, 20));
    expect(container).toBeEmptyDOMElement();
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it('shows nothing when the server has no verdict', async () => {
    current = { claimId: 7, claimStatus: 'denied', triage: null, choices: CHOICES };
    const { container } = renderCard();
    await waitFor(() => expect(mockApiRequest).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it('a therapist sees the verdict and no way to change it', async () => {
    role = 'therapist';
    renderCard();
    await screen.findByTestId('denial-triage-verdict');
    expect(screen.queryByTestId('denial-triage-change')).toBeNull();
  });

  it('a biller sets a different verdict: a choice and a reason are both required, then it is saved and shown', async () => {
    renderCard();
    fireEvent.click(await screen.findByTestId('denial-triage-change'));
    const save = screen.getByTestId('denial-triage-save');
    expect(save).toBeDisabled();

    fireEvent.click(screen.getByTestId('denial-triage-choice-appeal_candidate'));
    expect(save).toBeDisabled(); // no reason yet
    fireEvent.change(screen.getByTestId('denial-triage-note-input'), { target: { value: 'ok' } });
    expect(save).toBeDisabled(); // too short
    fireEvent.change(screen.getByTestId('denial-triage-note-input'), { target: { value: '  Original was never processed.  ' } });
    expect(save).toBeEnabled();
    expect(screen.getByText(/Nothing is sent to the payer/)).toBeInTheDocument();

    fireEvent.click(save);
    await waitFor(() =>
      expect(mockApiRequest).toHaveBeenCalledWith('POST', '/api/claims/7/triage', { verdict: 'appeal_candidate', note: 'Original was never processed.' }),
    );
    await waitFor(() => expect(screen.getByTestId('denial-triage-verdict')).toHaveTextContent('Appeal candidate'));
    expect(screen.getByTestId('denial-triage-source')).toHaveTextContent('Set by a biller');
    expect(screen.getByTestId('denial-triage-note')).toHaveTextContent('Original was never processed.');
    expect(screen.queryByTestId('denial-triage-form')).toBeNull();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Verdict updated' }));
  });

  it('a failed save keeps the form open and says the verdict was not changed', async () => {
    mockApiRequest.mockImplementation(async (method: string) => {
      if (method === 'GET') return json(DUPLICATE);
      throw new Error('500: {"message":"Failed to set the denial triage"}');
    });
    renderCard();
    fireEvent.click(await screen.findByTestId('denial-triage-change'));
    fireEvent.click(screen.getByTestId('denial-triage-choice-coverage'));
    fireEvent.change(screen.getByTestId('denial-triage-note-input'), { target: { value: 'Coverage ended.' } });
    fireEvent.click(screen.getByTestId('denial-triage-save'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Could not update the verdict', variant: 'destructive' })));
    expect(screen.getByTestId('denial-triage-form')).toBeInTheDocument();
    expect(screen.getByTestId('denial-triage-verdict')).toHaveTextContent('Duplicate');
  });

  it('a verdict the biller already set is not offered again', async () => {
    current = SET_BY_BILLER;
    renderCard();
    fireEvent.click(await screen.findByTestId('denial-triage-change'));
    expect(screen.queryByTestId('denial-triage-choice-appeal_candidate')).toBeNull();
    expect(screen.getByTestId('denial-triage-choice-duplicate')).toBeInTheDocument();
  });
});
