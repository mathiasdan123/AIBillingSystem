/**
 * Prior authorization request screens: the patient's request list, the
 * pre-send check gate on "Mark as sent", and the dashboard follow-up widget.
 * Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const mocks = vi.hoisted(() => ({ toast: vi.fn(), apiRequest: vi.fn() }));

vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@/lib/queryClient', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  apiRequest: mocks.apiRequest,
}));

import PriorAuthRequestsSection, { RequestDialog } from '../components/PriorAuthRequestsSection';
import PriorAuthFollowUpWidget from '../components/PriorAuthFollowUpWidget';
import { errorMessage, followUpLabel, formatDay } from '../lib/priorAuth';

const BASE = '/api/prior-auth-requests';

const requestView = (overrides: Record<string, unknown> = {}) => ({
  id: 9,
  patientId: 5,
  patientName: 'Test Patient',
  payerName: 'Synthetic Health',
  cptCode: '97530',
  diagnosisCode: 'F82',
  requestedUnits: 24,
  requestedStartDate: '2027-04-01',
  requestedEndDate: '2027-06-30',
  frequency: null,
  status: 'draft',
  attachedDocuments: [],
  hasLetter: true,
  letter: 'Synthetic letter.',
  submissionMethod: null,
  submittedDate: null,
  payerReferenceNumber: null,
  nextFollowUpDate: null,
  lastFollowUpDate: null,
  followUpCount: 0,
  decisionDate: null,
  deniedReason: null,
  treatmentAuthorizationId: null,
  daysOverdue: null,
  ...overrides,
});

/** Answers GETs from a table of url → body; records every other call. */
function serve(routes: Record<string, unknown>) {
  mocks.apiRequest.mockImplementation(async (method: string, url: string) => {
    if (method === 'GET' && url in routes) return { json: async () => routes[url] };
    if (method !== 'GET') return { json: async () => requestView({ status: 'submitted' }) };
    throw new Error(`404: {"message":"No stub for ${url}"}`);
  });
}

function renderWithClient(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
  mocks.apiRequest.mockReset();
  mocks.toast.mockReset();
});

describe('PriorAuthRequestsSection', () => {
  it('says so when the patient has no requests', async () => {
    serve({ [`${BASE}?patientId=5`]: [] });
    renderWithClient(<PriorAuthRequestsSection patientId={5} payerName="Synthetic Health" />);
    expect(await screen.findByText(/No authorization requests for this patient/)).toBeInTheDocument();
  });

  it('lists requests with their status and when the next follow-up is due', async () => {
    serve({
      [`${BASE}?patientId=5`]: [
        requestView({ id: 1, status: 'submitted', daysOverdue: 2 }),
        requestView({ id: 2, status: 'draft' }),
      ],
    });
    renderWithClient(<PriorAuthRequestsSection patientId={5} />);
    const sent = await screen.findByTestId('prior-auth-request-1');
    expect(sent).toHaveTextContent('2 days overdue');
    expect(sent).toHaveTextContent('Sent, waiting on payer');
    expect(screen.getByTestId('prior-auth-request-2')).toHaveTextContent('Draft');
    expect(screen.getByTestId('prior-auth-request-2')).not.toHaveTextContent('follow-up');
  });
});

describe('RequestDialog (draft)', () => {
  const rule = { id: 1, payerName: 'Synthetic Health', requiredDocuments: ['Plan of care'], submissionMethod: 'portal', portalUrl: 'https://portal.example.test', phone: null };

  it('shows what blocks sending and keeps "Mark as sent" disabled', async () => {
    serve({
      [`${BASE}/9`]: { request: requestView(), events: [{ id: 1, eventType: 'created', note: null, contactMethod: null, createdAt: '2027-03-10T12:00:00Z' }] },
      [`${BASE}/9/check`]: {
        ready: false,
        rule,
        findings: [
          { code: 'document_missing', severity: 'blocker', message: 'Synthetic Health asks for “Plan of care”, which is not marked as ready.' },
          { code: 'tax_id_missing', severity: 'warning', message: 'The practice tax ID is missing. Most payers ask for it.' },
        ],
      },
    });
    renderWithClient(<RequestDialog requestId={9} onClose={() => {}} />);
    expect(await screen.findByText('1 item to fix before sending.')).toBeInTheDocument();
    expect(screen.getByText(/asks for “Plan of care”/)).toBeInTheDocument();
    expect(screen.getByText(/tax ID is missing/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mark as sent' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Plan of care' })).not.toBeChecked();
    expect(screen.getByRole('link', { name: /Open payer portal/ })).toHaveAttribute('href', 'https://portal.example.test');
    expect(screen.getByText(/treating provider must review and approve the letter/)).toBeInTheDocument();
  });

  it('when nothing blocks, records the send with the method from the payer rule', async () => {
    serve({
      [`${BASE}/9`]: { request: requestView({ attachedDocuments: ['Plan of care'] }), events: [] },
      [`${BASE}/9/check`]: { ready: true, rule, findings: [] },
    });
    renderWithClient(<RequestDialog requestId={9} onClose={() => {}} />);
    expect(await screen.findByText('Nothing is blocking this request.')).toBeInTheDocument();
    const button = screen.getByRole('button', { name: 'Mark as sent' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Payer reference number'), { target: { value: 'REF-1' } });
    fireEvent.click(button);
    await waitFor(() =>
      expect(mocks.apiRequest).toHaveBeenCalledWith('POST', `${BASE}/9/submit`, { submissionMethod: 'portal', payerReferenceNumber: 'REF-1', note: '' }),
    );
  });

  it('an unsaved letter edit blocks the download and the send until it is saved', async () => {
    serve({
      [`${BASE}/9`]: { request: requestView(), events: [] },
      [`${BASE}/9/check`]: { ready: true, rule, findings: [] },
    });
    renderWithClient(<RequestDialog requestId={9} onClose={() => {}} />);
    const letter = await screen.findByDisplayValue('Synthetic letter.');
    fireEvent.change(letter, { target: { value: 'Synthetic letter, edited.' } });
    expect(screen.getByRole('button', { name: /Download request form/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Mark as sent' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save letter' }));
    await waitFor(() => expect(mocks.apiRequest).toHaveBeenCalledWith('PATCH', `${BASE}/9`, { letter: 'Synthetic letter, edited.' }));
  });
});

describe('RequestDialog (waiting on payer)', () => {
  it('needs a note for a follow-up and an authorization number for an approval', async () => {
    serve({ [`${BASE}/9`]: { request: requestView({ status: 'submitted', submittedDate: '2027-03-01', daysOverdue: 1 }), events: [] } });
    renderWithClient(<RequestDialog requestId={9} onClose={() => {}} />);
    const saveFollowUp = await screen.findByRole('button', { name: 'Save follow-up' });
    const saveDecision = screen.getByRole('button', { name: 'Save decision' });
    expect(saveFollowUp).toBeDisabled();
    expect(saveDecision).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Mark as sent' })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Who you reached and what they said'), { target: { value: 'Still in review.' } });
    fireEvent.click(saveFollowUp);
    await waitFor(() =>
      expect(mocks.apiRequest).toHaveBeenCalledWith('POST', `${BASE}/9/follow-up`, { note: 'Still in review.', outcome: 'still_pending', nextFollowUpDate: null }),
    );

    fireEvent.change(screen.getByLabelText('Authorization number'), { target: { value: 'AUTH-9' } });
    expect(saveDecision).toBeEnabled();
    fireEvent.change(screen.getByLabelText('Decision'), { target: { value: 'denied' } });
    expect(saveDecision).toBeDisabled();
  });
});

describe('PriorAuthFollowUpWidget', () => {
  it('counts what is due and marks overdue rows', async () => {
    serve({
      [`${BASE}/queue`]: [
        requestView({ id: 1, status: 'submitted', daysOverdue: 3 }),
        requestView({ id: 2, status: 'pending_info', daysOverdue: 0, patientName: 'Second Patient' }),
        requestView({ id: 3, status: 'submitted', daysOverdue: -4, patientName: 'Third Patient' }),
      ],
    });
    renderWithClient(<PriorAuthFollowUpWidget />);
    expect(await screen.findByText('2 due')).toBeInTheDocument();
    expect(screen.getByText(/3 waiting/)).toBeInTheDocument();
    expect(screen.getByTestId('follow-up-row-1')).toHaveTextContent('3 days overdue');
    expect(screen.getByTestId('follow-up-row-2')).toHaveTextContent('payer asked for more');
    expect(screen.getByTestId('follow-up-row-3')).toHaveTextContent('Follow up in 4 days');
  });

  it('has a plain empty state and a plain error state', async () => {
    serve({ [`${BASE}/queue`]: [] });
    const first = renderWithClient(<PriorAuthFollowUpWidget />);
    expect(await screen.findByText('No authorization requests are waiting on a payer.')).toBeInTheDocument();
    first.unmount();

    mocks.apiRequest.mockRejectedValue(new Error('500: {"message":"Failed"}'));
    renderWithClient(<PriorAuthFollowUpWidget />);
    expect(await screen.findByText(/Couldn’t load the follow-up list/)).toBeInTheDocument();
  });
});

describe('helpers', () => {
  it('pulls the server message out of an apiRequest error', () => {
    expect(errorMessage(new Error('409: {"message":"This request is not ready to send."}'))).toBe('This request is not ready to send.');
    expect(errorMessage(new Error('500: Internal Server Error'))).toBe('Internal Server Error');
    expect(errorMessage(null)).toBe('Please try again.');
  });

  it('words follow-up dates and formats days without shifting them', () => {
    expect(followUpLabel(null)).toBe('No follow-up date');
    expect(followUpLabel(0)).toBe('Follow up today');
    expect(followUpLabel(1)).toBe('1 day overdue');
    expect(followUpLabel(-1)).toBe('Follow up in 1 day');
    expect(formatDay('2027-01-01')).toBe('Jan 1, 2027');
    expect(formatDay(null)).toBe('—');
  });
});
