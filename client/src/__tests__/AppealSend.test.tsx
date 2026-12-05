/**
 * Appeals drawer: download the packet, and record how the appeal was sent
 * (method, day, confirmation number) instead of a bare "Mark as Submitted".
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  apiRequest: vi.fn(),
}));

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({
    user: { id: 'biller-a', practiceId: 1, role: 'billing' },
    isAuthenticated: true,
    isLoading: false,
    isAdmin: false,
    hasFinancialAccess: true,
  }),
}));
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@/lib/queryClient', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  apiRequest: mocks.apiRequest,
}));
vi.mock('@/components/TextToSpeech', () => ({ TextToSpeech: () => null }));

import Appeals, { describeAppealSubmission } from '../pages/appeals';
import { todayDateInput } from '@/lib/dateOnly';

const appeal = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  claimId: id * 10,
  practiceId: 1,
  appealLevel: 'initial',
  status: 'ready',
  denialCategory: null,
  deadlineDate: '2027-01-17T00:00:00.000Z',
  submittedDate: null,
  resolvedDate: null,
  appealedAmount: '300.00',
  recoveredAmount: null,
  appealLetter: `Letter for claim ${id}`,
  supportingDocs: [],
  readinessIssues: [],
  insurerResponse: null,
  notes: null,
  assignedTo: null,
  createdAt: '2026-11-18T00:00:00.000Z',
  claim: { id: id * 10, claimNumber: `SAMPLE-${id}`, totalAmount: '300.00', denialReason: 'Not medically necessary' },
  patientName: `Sample Patient ${id}`,
  ...over,
});

const dashboard = {
  totalDeniedAwaitingAppeal: 0, appealsPendingSubmission: 1, appealsPastDeadline: 0, successRate: 0, totalRecovered: 0, last90DaysWon: 0, last90DaysTotal: 0,
};

function renderWith(appeals: any[], openId: number) {
  window.history.replaceState({}, '', `/appeals?appealId=${openId}`);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: Infinity } } });
  qc.setQueryData(['/api/appeals/dashboard'], dashboard);
  qc.setQueryData(['/api/appeals/denied-claims'], []);
  qc.setQueryData(['/api/appeals'], appeals);
  return render(
    <QueryClientProvider client={qc}>
      <Appeals />
    </QueryClientProvider>,
  );
}

const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
  mocks.apiRequest.mockResolvedValue({ json: async () => ({ message: "Appeal marked as submitted. A task to check for the payer's answer is due 2027-01-02." }) });
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  (URL as any).createObjectURL = vi.fn(() => 'blob:packet');
  (URL as any).revokeObjectURL = vi.fn();
});
afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});

describe('describeAppealSubmission', () => {
  it('says how, when, the confirmation number and where', () => {
    expect(describeAppealSubmission({ method: 'fax', sentDate: '2026-12-03', confirmationNumber: 'FX-88213', sentTo: '800-555-0100', note: null })).toBe(
      'Fax on Dec 3, 2026 · confirmation FX-88213 · to 800-555-0100',
    );
    expect(describeAppealSubmission({ method: null, sentDate: '2026-12-03', confirmationNumber: null, sentTo: null, note: null })).toBe('Dec 3, 2026');
  });
});

describe('recording that an appeal was sent', () => {
  it('opens a form instead of marking it sent in one click', async () => {
    renderWith([appeal(1)], 1);
    fireEvent.click(await screen.findByTestId('button-mark-submitted'));

    const form = await screen.findByTestId('dialog-send-appeal');
    expect(form).toHaveTextContent('This does not send anything.');
    expect(mocks.apiRequest).not.toHaveBeenCalled();
    // The day defaults to today and cannot be later.
    const date = within(form).getByTestId('input-send-date') as HTMLInputElement;
    expect(date.value).toBe(todayDateInput());
    expect(date.max).toBe(todayDateInput());
    // Nothing can be recorded until the way it was sent is chosen.
    expect(within(form).getByTestId('button-confirm-sent')).toBeDisabled();
    expect(screen.queryByTestId('send-not-ready-warning')).toBeNull();
  });

  it('sends the method, the day, the confirmation number and where it went', async () => {
    renderWith([appeal(1)], 1);
    fireEvent.click(await screen.findByTestId('button-mark-submitted'));
    const form = await screen.findByTestId('dialog-send-appeal');

    fireEvent.click(within(form).getByTestId('send-method-fax'));
    expect(within(form).getByTestId('send-method-fax')).toHaveAttribute('aria-pressed', 'true');
    expect(form).toHaveTextContent('Fax confirmation number (optional)');
    fireEvent.change(within(form).getByTestId('input-send-date'), { target: { value: '2026-12-03' } });
    fireEvent.change(within(form).getByTestId('input-send-confirmation'), { target: { value: ' FX-88213 ' } });
    fireEvent.change(within(form).getByTestId('input-send-to'), { target: { value: '800-555-0100' } });
    fireEvent.click(within(form).getByTestId('button-confirm-sent'));

    await waitFor(() => expect(mocks.apiRequest).toHaveBeenCalledTimes(1));
    expect(mocks.apiRequest).toHaveBeenCalledWith('POST', '/api/appeals/1/submit', {
      method: 'fax',
      sentDate: '2026-12-03',
      confirmationNumber: 'FX-88213',
      sentTo: '800-555-0100',
      note: undefined,
    });
    // The server's message says when the follow-up task is due.
    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ description: expect.stringContaining('is due 2027-01-02') })),
    );
  });

  it('changes the wording of the reference field with the way it was sent', async () => {
    renderWith([appeal(1)], 1);
    fireEvent.click(await screen.findByTestId('button-mark-submitted'));
    const form = await screen.findByTestId('dialog-send-appeal');
    fireEvent.click(within(form).getByTestId('send-method-mail'));
    expect(form).toHaveTextContent('Tracking number (certified mail) (optional)');
    fireEvent.click(within(form).getByTestId('send-method-portal'));
    expect(form).toHaveTextContent('Portal reference number (optional)');
  });

  it('will not record a day in the future', async () => {
    renderWith([appeal(1)], 1);
    fireEvent.click(await screen.findByTestId('button-mark-submitted'));
    const form = await screen.findByTestId('dialog-send-appeal');
    fireEvent.click(within(form).getByTestId('send-method-fax'));
    fireEvent.change(within(form).getByTestId('input-send-date'), { target: { value: '2999-01-01' } });
    expect(within(form).getByTestId('button-confirm-sent')).toBeDisabled();
  });

  it('warns when the letter is not marked ready', async () => {
    renderWith([appeal(1, { status: 'draft', readinessIssues: ['Placeholder in the letter', 'No denial date'] })], 1);
    fireEvent.click(await screen.findByTestId('button-mark-submitted'));
    const warning = await screen.findByTestId('send-not-ready-warning');
    expect(warning).toHaveTextContent('This letter is not marked ready.');
    expect(warning).toHaveTextContent('2 items are still open.');
  });

  it('shows how a sent appeal went out', async () => {
    renderWith(
      [appeal(1, { status: 'submitted', submission: { method: 'mail', sentDate: '2026-12-01', confirmationNumber: '7019 0000 1111', sentTo: null, note: null } })],
      1,
    );
    expect(await screen.findByTestId('text-appeal-sent')).toHaveTextContent('Mail on Dec 1, 2026 · confirmation 7019 0000 1111');
    // Already sent: no button to send it again.
    expect(screen.queryByTestId('button-mark-submitted')).toBeNull();
  });

  it('shows nothing about sending when none was recorded', async () => {
    renderWith([appeal(1, { status: 'submitted' })], 1);
    await screen.findByTestId('button-download-packet');
    expect(screen.queryByTestId('text-appeal-sent')).toBeNull();
  });
});

describe('downloading the packet', () => {
  const pdfResponse = (ready: boolean) => ({
    ok: true,
    headers: new Headers({ 'Content-Disposition': 'attachment; filename="appeal-1-SAMPLE-1.pdf"', 'X-Appeal-Packet-Ready': ready ? 'true' : 'false' }),
    blob: async () => new Blob(['%PDF-'], { type: 'application/pdf' }),
  });

  it('fetches the packet for the open appeal and saves it under the name the server gave', async () => {
    fetchMock.mockResolvedValue(pdfResponse(true));
    const clicked: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.download);
    });
    renderWith([appeal(1)], 1);

    fireEvent.click(await screen.findByTestId('button-download-packet'));

    await waitFor(() => expect(clicked).toEqual(['appeal-1-SAMPLE-1.pdf']));
    expect(fetchMock).toHaveBeenCalledWith('/api/appeals/1/packet.pdf', { credentials: 'include' });
    expect(mocks.toast).not.toHaveBeenCalled();
    click.mockRestore();
  });

  it('says so when what was downloaded is a draft', async () => {
    fetchMock.mockResolvedValue(pdfResponse(false));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    renderWith([appeal(1, { status: 'draft', readinessIssues: ['Placeholder in the letter'] })], 1);
    fireEvent.click(await screen.findByTestId('button-download-packet'));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Draft packet downloaded' })));
    click.mockRestore();
  });

  it('reports a failure instead of saving an error page as a PDF', async () => {
    fetchMock.mockResolvedValue({ ok: false, headers: new Headers(), blob: async () => new Blob([]) });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    renderWith([appeal(1)], 1);
    fireEvent.click(await screen.findByTestId('button-download-packet'));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' })));
    expect(click).not.toHaveBeenCalled();
    click.mockRestore();
  });

  it('asks for unsaved letter changes to be saved first', async () => {
    renderWith([appeal(1)], 1);
    const button = await screen.findByTestId('button-download-packet');
    expect(button).not.toBeDisabled();
    expect(screen.getByTestId('text-packet-hint')).toHaveTextContent('in one file');

    const letter = screen.getByDisplayValue('Letter for claim 1');
    fireEvent.change(letter, { target: { value: 'Letter for claim 1, edited' } });

    expect(screen.getByTestId('button-download-packet')).toBeDisabled();
    expect(screen.getByTestId('text-packet-hint')).toHaveTextContent('Save your changes first so the packet carries them.');
  });
});
