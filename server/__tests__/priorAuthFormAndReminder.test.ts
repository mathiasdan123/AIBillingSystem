/**
 * Prior authorization request form (PDF) and the follow-up reminder email.
 * Synthetic values only.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import PDFDocument from 'pdfkit';
import { buildDocumentChecklist, formatFormDate, renderPriorAuthForm, type PriorAuthFormInput } from '../services/priorAuthFormRenderer';
import { buildFollowUpReminder } from '../services/priorAuthFollowUpReminder';

const form = (overrides: Partial<PriorAuthFormInput> = {}): PriorAuthFormInput => ({
  generatedOn: '2027-03-10',
  payer: { name: 'Synthetic Health', reviewOrganization: 'Synthetic Review Co', submissionMethod: 'portal', referenceNumber: null },
  patient: { name: 'Test Patient', dateOfBirth: '2018-05-05', memberId: 'M123456', groupNumber: 'G77', subscriberName: 'Parent Patient', relationship: 'child' },
  provider: { practiceName: 'Synthetic Therapy', npi: '1234567893', taxId: '00-0000000', address: '1 Test St, Testville', phone: '555-0100' },
  service: { cptCode: '97530', cptDescription: 'Therapeutic activities', diagnosisCode: 'F82', requestedUnits: 24, startDate: '2027-04-01', endDate: '2027-06-30', frequency: '2 visits a week' },
  documents: [{ name: 'Plan of care', ready: true }, { name: 'Initial evaluation', ready: false }],
  letter: 'To whom it may concern.\n\nThis synthetic letter supports the request.',
  ...overrides,
});

/**
 * Renders the form while recording every string it writes and every page it
 * starts. Reading the finished PDF back needs a canvas library that is not
 * installed everywhere, so the test watches the writer instead.
 */
async function render(input: PriorAuthFormInput): Promise<{ buffer: Buffer; text: string; pages: number }> {
  const written: string[] = [];
  const originalText = (PDFDocument.prototype as any).text;
  const spy = vi.spyOn(PDFDocument.prototype as any, 'text').mockImplementation(function (this: any, ...args: unknown[]) {
    written.push(String(args[0]));
    return originalText.apply(this, args);
  });
  const pageSpy = vi.spyOn(PDFDocument.prototype as any, 'addPage');
  const buffer = await renderPriorAuthForm(input);
  const pages = pageSpy.mock.calls.length;
  spy.mockRestore();
  pageSpy.mockRestore();
  return { buffer, text: written.join(' ').replace(/\s+/g, ' '), pages };
}

afterEach(() => vi.restoreAllMocks());

describe('renderPriorAuthForm', () => {
  it('prints the member, provider, service and documents, with the letter on its own page', async () => {
    const { buffer, text, pages } = await render(form());
    expect(buffer.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pages).toBe(2);
    for (const expected of [
      'Prior Authorization Request', 'Synthetic Health', 'Synthetic Review Co', 'Test Patient', '05/05/2018', 'M123456', 'G77',
      'Parent Patient', '1234567893', '00-0000000', '97530', 'Therapeutic activities', 'F82', '24', '04/01/2027', '06/30/2027',
      '2 visits a week', 'Plan of care', 'Initial evaluation (not included)', 'Letter of Medical Necessity', 'This synthetic letter supports the request.',
    ]) {
      expect(text, expected).toContain(expected);
    }
  });

  it('is one page with no letter, and shows a dash for values that are missing', async () => {
    const base = form();
    const { text, pages } = await render({ ...base, letter: null, patient: { ...base.patient, memberId: null }, documents: [] });
    expect(pages).toBe(1);
    expect(text).not.toContain('Letter of Medical Necessity');
    expect(text).toContain('None listed.');
    expect(text).toContain('—');
  });
});

describe('form helpers', () => {
  it('formats dates the way payer forms expect and leaves anything else as given', () => {
    expect(formatFormDate('2027-04-01')).toBe('04/01/2027');
    expect(formatFormDate(null)).toBe('—');
    expect(formatFormDate('next week')).toBe('next week');
  });

  it('lists what the payer asks for first, marked ready or not, then anything else being sent', () => {
    expect(buildDocumentChecklist(['Plan of care', 'Initial evaluation'], ['plan of care', 'Progress note'])).toEqual([
      { name: 'Plan of care', ready: true },
      { name: 'Initial evaluation', ready: false },
      { name: 'Progress note', ready: true },
    ]);
    expect(buildDocumentChecklist(null, null)).toEqual([]);
  });
});

describe('buildFollowUpReminder', () => {
  it('returns nothing when no request is due', () => {
    expect(buildFollowUpReminder([], 'Synthetic Therapy')).toBeNull();
  });

  it('groups by payer and due state, most overdue first, and escapes payer names', () => {
    const reminder = buildFollowUpReminder(
      [
        { payerName: 'Synthetic Health', status: 'submitted', daysOverdue: 0 },
        { payerName: 'Synthetic Health', status: 'submitted', daysOverdue: 0 },
        { payerName: 'Plan <b>Two</b>', status: 'pending_info', daysOverdue: 4 },
        { payerName: null, status: 'submitted', daysOverdue: null },
      ],
      'Synthetic Therapy',
    )!;
    expect(reminder.subject).toBe('4 prior authorization requests to follow up — Synthetic Therapy');
    const lines = reminder.text.split('\n');
    expect(lines[1]).toBe('Payer not recorded: 1 — No follow-up date set');
    expect(lines[2]).toBe('Plan <b>Two</b>: 1 — 4 days overdue (payer asked for more information)');
    expect(lines[3]).toBe('Synthetic Health: 2 — Due today');
    expect(reminder.html).toContain('Plan &lt;b&gt;Two&lt;/b&gt;');
    expect(reminder.html).not.toContain('<b>Two</b>');
  });

  it('uses the singular for one request', () => {
    const reminder = buildFollowUpReminder([{ payerName: 'Synthetic Health', status: 'submitted', daysOverdue: 1 }], null)!;
    expect(reminder.subject).toBe('1 prior authorization request to follow up — Your practice');
    expect(reminder.text).toContain('1 day overdue');
  });
});
