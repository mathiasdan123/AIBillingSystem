import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The appeal packet: what goes in it, what a draft looks like, and that the
 * records are read for the caller's practice only.
 */

const H = vi.hoisted(() => ({
  state: { remittanceRows: [] as any[], wheres: [] as any[] },
  storage: {
    getClaim: vi.fn(),
    getPatient: vi.fn(),
    getPractice: vi.fn(),
    getClaimLineItems: vi.fn(),
    getCptCodes: vi.fn(),
    getIcd10Codes: vi.fn(),
  },
}));

vi.mock('../db', () => ({
  db: {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: (w: any) => {
            H.state.wheres.push(w);
            return { orderBy: async () => H.state.remittanceRows };
          },
        }),
      }),
    }),
  },
}));
vi.mock('../../shared/schema', () => ({
  remittanceAdvice: { id: 'ra.id', practiceId: 'ra.practiceId', receivedDate: 'ra.receivedDate', checkDate: 'ra.checkDate', payerName: 'ra.payerName', checkNumber: 'ra.checkNumber' },
  remittanceLineItems: { id: 'rl.id', remittanceId: 'rl.remittanceId', claimId: 'rl.claimId' },
}));
vi.mock('drizzle-orm', () => ({
  and: (...a: any[]) => ({ and: a }),
  asc: (a: any) => a,
  eq: (a: any, b: any) => ({ eq: [a, b] }),
}));
vi.mock('../storage', () => ({ storage: H.storage }));
vi.mock('../services/logger', () => ({ default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

import {
  appealPacketFileName,
  buildAppealPacketContent,
  loadAppealPacket,
  pdfSafeText,
  renderAppealPacketPdf,
} from '../services/appealPacketService';

const APPEAL = (over: any = {}) => ({
  id: 12, claimId: 7, practiceId: 1, appealLevel: 'first_appeal', status: 'ready',
  appealLetter: 'Sample Practice\n\nRe: Appeal of claim CLM-1001\n\nWe ask that you reconsider this denial.\n\nSincerely,\nSample Biller',
  readinessIssues: [], supportingDocs: [{ name: 'Progress note 2026-10-02', type: 'clinical' }, { name: 'Authorization letter' }, { url: 'x' }],
  deadlineDate: '2027-01-15', denialDate: '2026-11-16', deadlineSource: 'payer_policy', deadlinePolicyDays: 60, appealedAmount: '216.00',
  ...over,
});
const CLAIM = (over: any = {}) => ({
  id: 7, practiceId: 1, patientId: 3, claimNumber: 'CLM-1001', totalAmount: '216.00', paidAmount: '0.00',
  denialReason: 'CO-197: Precertification absent', authorizationNumber: 'AUTH-9', ...over,
});
const PATIENT = { id: 3, firstName: 'Sample', lastName: 'Patient', insuranceId: 'W123456789', dateOfBirth: '2018-04-11', insuranceProvider: 'Sample Payer' };
const PRACTICE = { id: 1, name: 'Sample Practice', npi: '1234567893', address: '123 Main St, Newark NJ 07102', phone: '555-0100' };
const LINE = { dateOfService: '2026-10-02', cptCode: '97530', cptDescription: 'Therapeutic activities', modifier: 'GO', icd10Code: 'F84.0', units: 4, amount: '216.00' };
const REMIT = (over: any = {}) => ({
  receivedDate: '2026-11-16', checkDate: '2026-11-15', payerName: 'Sample Payer', checkNumber: 'EFT-9', payerClaimId: 'PCN-55',
  serviceDate: '2026-10-02', cptCode: '97530', claimStatusCode: '4', chargedAmount: '216.00', allowedAmount: '0.00', paidAmount: '0.00',
  patientResponsibility: '0.00',
  adjustmentReasonCodes: [{ code: 'CO-197', description: 'Precertification/authorization/notification absent' }],
  remarkCodes: [{ code: 'N54', description: 'Claim information is inconsistent' }],
  ...over,
});
const build = (over: any = {}) =>
  buildAppealPacketContent({ appeal: APPEAL(), claim: CLAIM(), patient: PATIENT, practice: PRACTICE, lineItems: [LINE], remittanceLines: [REMIT()], generatedOn: '2026-12-05', ...over });

/** The text pdfkit wrote, read back out of an uncompressed file. */
function pdfText(pdf: Buffer): string {
  const raw = pdf.toString('latin1');
  const lines: string[] = [];
  for (const match of raw.matchAll(/\[((?:<[0-9a-fA-F]*>|[-\d.\s])*)\]\s*TJ/g)) {
    let line = '';
    for (const hex of match[1].matchAll(/<([0-9a-fA-F]*)>/g)) line += Buffer.from(hex[1], 'hex').toString('latin1');
    lines.push(line);
  }
  return lines.join('\n');
}
const pageCount = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length;

beforeEach(() => {
  vi.clearAllMocks();
  H.state.remittanceRows = [];
  H.state.wheres = [];
  H.storage.getClaim.mockResolvedValue(CLAIM());
  H.storage.getPatient.mockResolvedValue(PATIENT);
  H.storage.getPractice.mockResolvedValue(PRACTICE);
  H.storage.getClaimLineItems.mockResolvedValue([{ cptCodeId: 11, icd10CodeId: 22, units: 4, amount: '216.00', dateOfService: '2026-10-02', modifier: 'GO' }]);
  H.storage.getCptCodes.mockResolvedValue([{ id: 11, code: '97530', description: 'Therapeutic activities' }]);
  H.storage.getIcd10Codes.mockResolvedValue([{ id: 22, code: 'F84.0', description: 'Autistic disorder' }]);
});

describe('buildAppealPacketContent', () => {
  it('carries the letter as written and the claim, patient and practice details', () => {
    const content = build();
    expect(content.letter).toBe(APPEAL().appealLetter);
    expect(content.notReady).toEqual([]);
    expect(content.appealLevel).toBe('first appeal');
    expect(content.practice).toEqual({ name: 'Sample Practice', npi: '1234567893', address: '123 Main St, Newark NJ 07102', phone: '555-0100' });
    expect(content.claim).toEqual({
      claimNumber: 'CLM-1001',
      patientName: 'Sample Patient',
      memberId: 'W123456789',
      dateOfBirth: '2018-04-11',
      payerName: 'Sample Payer',
      datesOfService: ['2026-10-02'],
      totalBilled: 216,
      paidToDate: 0,
      appealedAmount: 216,
      denialReason: 'CO-197: Precertification absent',
      denialDate: '2026-11-16',
      authorizationNumber: 'AUTH-9',
    });
    expect(content.deadline).toEqual({ date: '2027-01-15', basis: 'Denial date + 60 days (payer plan appeal rights)' });
  });

  it('lists the service lines with the codes as billed', () => {
    expect(build().serviceLines).toEqual([
      { dateOfService: '2026-10-02', cptCode: '97530', cptDescription: 'Therapeutic activities', modifier: 'GO', icd10Code: 'F84.0', units: 4, amount: 216 },
    ]);
  });

  it("lists the payer's remittance lines with status, amounts and codes", () => {
    expect(build().remittanceLines).toEqual([
      {
        remittanceDate: '2026-11-15',
        payerName: 'Sample Payer',
        checkNumber: 'EFT-9',
        payerClaimId: 'PCN-55',
        serviceDate: '2026-10-02',
        cptCode: '97530',
        claimStatus: '4 (Denied)',
        charged: 216,
        allowed: 0,
        paid: 0,
        patientResponsibility: 0,
        reasonCodes: ['CO-197: Precertification/authorization/notification absent'],
        remarkCodes: ['N54: Claim information is inconsistent'],
      },
    ]);
  });

  it('falls back to the received date, and shows an amount that is missing as missing', () => {
    const [line] = build({ remittanceLines: [REMIT({ checkDate: null, allowedAmount: null, claimStatusCode: null, adjustmentReasonCodes: null, remarkCodes: null })] }).remittanceLines;
    expect(line).toMatchObject({ remittanceDate: '2026-11-16', allowed: null, claimStatus: null, reasonCodes: [], remarkCodes: [] });
  });

  it('keeps only supporting documents that have a name', () => {
    expect(build().supportingDocs).toEqual([
      { name: 'Progress note 2026-10-02', type: 'clinical' },
      { name: 'Authorization letter', type: null },
    ]);
    expect(build({ appeal: APPEAL({ supportingDocs: null }) }).supportingDocs).toEqual([]);
  });

  it('says why a letter is not ready, whichever way the reasons were stored', () => {
    expect(build({ appeal: APPEAL({ readinessIssues: ['Placeholder [PROVIDER NAME]', { message: 'No clinical note' }, { code: 'missing_npi' }, {}] }) }).notReady).toEqual([
      'Placeholder [PROVIDER NAME]',
      'No clinical note',
      'missing_npi',
    ]);
    expect(build({ appeal: APPEAL({ appealLetter: '  ' }) }).notReady).toEqual(['There is no appeal letter yet.']);
  });

  it('collects the dates of service from the claim and the remittance, in order, once each', () => {
    const content = build({
      lineItems: [{ ...LINE, dateOfService: '2026-10-09' }, LINE],
      remittanceLines: [REMIT({ serviceDate: '2026-10-02' }), REMIT({ serviceDate: '2026-09-25' })],
    });
    expect(content.claim.datesOfService).toEqual(['2026-09-25', '2026-10-02', '2026-10-09']);
  });

  it('copes with a claim that has almost nothing on file', () => {
    const content = build({ appeal: APPEAL({ deadlineDate: null, appealedAmount: null }), claim: CLAIM({ claimNumber: null, denialReason: null, authorizationNumber: null }), patient: null, practice: null, lineItems: [], remittanceLines: [] });
    expect(content.claim).toMatchObject({ claimNumber: '7', patientName: 'Unknown', memberId: null, payerName: null, datesOfService: [], appealedAmount: null });
    expect(content.practice.name).toBe('Practice');
    expect(content.deadline).toBeNull();
  });
});

describe('appealPacketFileName', () => {
  it('names the appeal and the claim, never the patient', () => {
    expect(appealPacketFileName(build())).toBe('appeal-12-CLM-1001.pdf');
    expect(appealPacketFileName(build())).not.toMatch(/sample|patient/i);
  });
  it('marks a draft, and keeps the name safe for a header', () => {
    expect(appealPacketFileName(build({ appeal: APPEAL({ readinessIssues: ['x'] }) }))).toBe('appeal-12-CLM-1001-DRAFT.pdf');
    expect(appealPacketFileName(build({ claim: CLAIM({ claimNumber: 'A/B "C"\r\n;x' }) }))).toBe('appeal-12-A-B-C-x.pdf');
  });
});

describe('pdfSafeText', () => {
  it('keeps ordinary text, accents and typographic quotes', () => {
    expect(pdfSafeText('Niño “quoted” — it’s 50% • done…')).toBe('Niño “quoted” — it’s 50% • done…');
  });
  it('spells out or marks what the built-in fonts cannot draw', () => {
    expect(pdfSafeText('A → B\tC\r\nD ✓ ☐ 日本')).toBe('A -> B    C\nD x [ ] ??');
    expect(pdfSafeText('zero​width space')).toBe('zerowidth space');
  });
});

describe('renderAppealPacketPdf', () => {
  it('draws the letter, then the three enclosures, each on its own page', async () => {
    const pdf = await renderAppealPacketPdf(build(), { compress: false });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pageCount(pdf)).toBe(4);
    const text = pdfText(pdf);
    expect(text).toContain('We ask that you reconsider this denial.');
    expect(text).toContain('Enclosure 1: Claim summary');
    expect(text).toContain('Sample Practice, NPI 1234567893');
    expect(text).toContain('W123456789');
    expect(text).toContain('2027-01-15 (Denial date + 60 days (payer plan appeal rights))');
    expect(text).toContain('97530, modifier GO');
    expect(text).toContain('Enclosure 2: Remittance advice for this claim');
    expect(text).toContain('4 (Denied)');
    expect(text).toContain('CO-197: Precertification/authorization/notification absent');
    expect(text).toContain('Enclosure 3: Supporting documents');
    expect(text).toContain('1. Progress note 2026-10-02 (clinical)');
    expect(text).toContain('Page 1 of 4');
    expect(text).toContain('Page 4 of 4');
    // The enclosures come after the letter.
    expect(text.indexOf('We ask that you reconsider')).toBeLessThan(text.indexOf('Enclosure 1'));
    expect(text.indexOf('Enclosure 1')).toBeLessThan(text.indexOf('Enclosure 2'));
    expect(text.indexOf('Enclosure 2')).toBeLessThan(text.indexOf('Enclosure 3'));
  });

  it('a ready packet carries no draft marking', async () => {
    expect(pdfText(await renderAppealPacketPdf(build(), { compress: false }))).not.toContain('DRAFT');
  });

  it('a packet that is not ready says DRAFT on every page and lists what is open', async () => {
    const pdf = await renderAppealPacketPdf(build({ appeal: APPEAL({ readinessIssues: ['The letter still has a placeholder: [PROVIDER NAME]'] }) }), { compress: false });
    const text = pdfText(pdf);
    expect(text).toContain('- The letter still has a placeholder: [PROVIDER NAME]');
    // Once at the top of the letter and once in each page's footer.
    expect(text.match(/DRAFT - NOT READY TO SEND/g)).toHaveLength(1 + pageCount(pdf));
  });

  it('says so when there is no remittance and no supporting document on file', async () => {
    const text = pdfText(await renderAppealPacketPdf(build({ remittanceLines: [], appeal: APPEAL({ supportingDocs: [] }), lineItems: [] }), { compress: false }));
    expect(text).toContain('No remittance advice is on file for this claim.');
    expect(text).toContain('No supporting documents are listed on this appeal.');
    expect(text).toContain('No service lines are on file for this claim.');
  });

  it('runs a long letter over several pages and numbers them all', async () => {
    const long = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}. ${'The service was medically necessary. '.repeat(8)}`).join('\n\n');
    const pdf = await renderAppealPacketPdf(build({ appeal: APPEAL({ appealLetter: long }) }), { compress: false });
    const pages = pageCount(pdf);
    expect(pages).toBeGreaterThan(5);
    const text = pdfText(pdf);
    expect(text).toContain('Paragraph 60.');
    expect(text).toContain(`Page ${pages} of ${pages}`);
  });

  it('compresses by default', async () => {
    const small = await renderAppealPacketPdf(build());
    expect(small.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdfText(small)).toBe('');
  });
});

describe('loadAppealPacket', () => {
  it('reads the claim, its lines with codes resolved, and the remittance lines', async () => {
    H.state.remittanceRows = [REMIT()];
    const content = await loadAppealPacket(1, APPEAL(), '2026-12-05');
    expect(content).not.toBeNull();
    expect(content!.serviceLines).toEqual([
      { dateOfService: '2026-10-02', cptCode: '97530', cptDescription: 'Therapeutic activities', modifier: 'GO', icd10Code: 'F84.0', units: 4, amount: 216 },
    ]);
    expect(content!.remittanceLines).toHaveLength(1);
    expect(content!.generatedOn).toBe('2026-12-05');
  });

  it("asks for remittance lines by the practice's own remittances and this claim", async () => {
    await loadAppealPacket(1, APPEAL(), '2026-12-05');
    expect(H.state.wheres).toEqual([{ and: [{ eq: ['ra.practiceId', 1] }, { eq: ['rl.claimId', 7] }] }]);
  });

  it("returns nothing for another practice's appeal, and reads nothing", async () => {
    expect(await loadAppealPacket(2, APPEAL(), '2026-12-05')).toBeNull();
    expect(H.storage.getClaim).not.toHaveBeenCalled();
    expect(H.state.wheres).toEqual([]);
  });

  it("returns nothing when the appeal points at another practice's claim", async () => {
    H.storage.getClaim.mockResolvedValue(CLAIM({ practiceId: 2 }));
    expect(await loadAppealPacket(1, APPEAL(), '2026-12-05')).toBeNull();
    expect(H.storage.getPatient).not.toHaveBeenCalled();
    expect(H.state.wheres).toEqual([]);
  });

  it('leaves a code that cannot be resolved empty instead of printing a row id', async () => {
    H.storage.getCptCodes.mockResolvedValue([]);
    const content = await loadAppealPacket(1, APPEAL(), '2026-12-05');
    expect(content!.serviceLines[0]).toMatchObject({ cptCode: null, cptDescription: null, icd10Code: 'F84.0' });
  });
});
