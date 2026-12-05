/**
 * The appeal packet: one PDF the biller can send.
 *
 * Until now an appeal was a letter in a text box. Sending it meant copying
 * the text out and assembling the rest by hand: the claim's details, the
 * payer's own remittance lines that show the denial, and a list of what is
 * enclosed. This module puts those in one document, in the order a payer's
 * appeals unit reads them:
 *
 *   1. the letter, exactly as the biller left it;
 *   2. a claim summary and the service lines as billed;
 *   3. the remittance lines the payer sent for this claim;
 *   4. the list of documents enclosed.
 *
 * Nothing here writes anything or contacts anyone. `buildAppealPacketContent`
 * is pure; `loadAppealPacket` reads the records for one appeal, every query
 * carrying the practice id; `renderAppealPacketPdf` draws the result.
 *
 * A letter that is not ready to send can still be downloaded, so the biller
 * can see it on paper, but every page then says DRAFT and the first page
 * lists what is still open.
 */
import PDFDocument from 'pdfkit';
import { and, asc, eq } from 'drizzle-orm';
import { db } from '../db';
import { remittanceAdvice, remittanceLineItems } from '../../shared/schema';
import { storage } from '../storage';
import { describeDeadlineBasis } from './appealGroundingService';
import { adjustmentReasonCodeEntries, remarkCodeEntries } from './eraDenialService';

export interface PacketServiceLine {
  dateOfService: string | null;
  cptCode: string | null;
  cptDescription: string | null;
  modifier: string | null;
  icd10Code: string | null;
  units: number;
  amount: number;
}

export interface PacketRemittanceLine {
  remittanceDate: string | null;
  payerName: string | null;
  checkNumber: string | null;
  payerClaimId: string | null;
  serviceDate: string | null;
  cptCode: string | null;
  claimStatus: string | null;
  charged: number | null;
  allowed: number | null;
  paid: number | null;
  patientResponsibility: number | null;
  reasonCodes: string[];
  remarkCodes: string[];
}

export interface AppealPacketContent {
  appealId: number;
  appealLevel: string;
  /** Why the letter is not ready to send. Empty = ready. */
  notReady: string[];
  letter: string;
  practice: { name: string; npi: string | null; address: string | null; phone: string | null };
  claim: {
    claimNumber: string;
    patientName: string;
    memberId: string | null;
    dateOfBirth: string | null;
    payerName: string | null;
    datesOfService: string[];
    totalBilled: number;
    paidToDate: number;
    appealedAmount: number | null;
    denialReason: string | null;
    denialDate: string | null;
    authorizationNumber: string | null;
  };
  deadline: { date: string; basis: string | null } | null;
  serviceLines: PacketServiceLine[];
  remittanceLines: PacketRemittanceLine[];
  supportingDocs: Array<{ name: string; type: string | null }>;
  /** The day the packet was produced (YYYY-MM-DD). */
  generatedOn: string;
}

const CLAIM_STATUS_TEXT: Record<string, string> = {
  '1': 'Processed as primary',
  '2': 'Processed as secondary',
  '3': 'Processed as tertiary',
  '4': 'Denied',
  '19': 'Processed as primary, forwarded',
  '22': 'Reversal of previous payment',
};

const money = (value: unknown): number | null => {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};
const dateOnly = (value: unknown): string | null => {
  if (value == null || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  const s = String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
};
const text = (value: unknown): string | null => {
  if (value == null) return null;
  const s = String(value).trim();
  return s || null;
};

export interface AppealPacketInput {
  appeal: any;
  claim: any;
  patient: any | null;
  practice: any | null;
  /** Claim lines with their codes resolved (cptCode / icd10Code hold the code itself). */
  lineItems: Array<{ dateOfService?: unknown; cptCode?: string | null; cptDescription?: string | null; modifier?: string | null; icd10Code?: string | null; units?: unknown; amount?: unknown }>;
  /** Remittance lines matched to this claim, each with its remittance's header fields. */
  remittanceLines: any[];
  generatedOn: string;
}

/** Arrange the records for one appeal into what the packet prints. Pure. */
export function buildAppealPacketContent(input: AppealPacketInput): AppealPacketContent {
  const { appeal, claim, patient, practice } = input;
  const letter = typeof appeal.appealLetter === 'string' ? appeal.appealLetter.trim() : '';

  const notReady: string[] = [];
  if (!letter) notReady.push('There is no appeal letter yet.');
  for (const issue of Array.isArray(appeal.readinessIssues) ? appeal.readinessIssues : []) {
    const reason = typeof issue === 'string' ? issue : text(issue?.message) ?? text(issue?.code);
    if (reason) notReady.push(reason);
  }

  const serviceLines: PacketServiceLine[] = (input.lineItems ?? []).map((item) => ({
    dateOfService: dateOnly(item.dateOfService),
    cptCode: text(item.cptCode),
    cptDescription: text(item.cptDescription),
    modifier: text(item.modifier),
    icd10Code: text(item.icd10Code),
    units: Number(item.units) > 0 ? Number(item.units) : 1,
    amount: money(item.amount) ?? 0,
  }));

  const remittanceLines: PacketRemittanceLine[] = (input.remittanceLines ?? []).map((line) => {
    const status = text(line.claimStatusCode);
    return {
      remittanceDate: dateOnly(line.checkDate) ?? dateOnly(line.receivedDate),
      payerName: text(line.payerName),
      checkNumber: text(line.checkNumber),
      payerClaimId: text(line.payerClaimId),
      serviceDate: dateOnly(line.serviceDate),
      cptCode: text(line.cptCode),
      claimStatus: status ? `${status}${CLAIM_STATUS_TEXT[status] ? ` (${CLAIM_STATUS_TEXT[status]})` : ''}` : null,
      charged: money(line.chargedAmount),
      allowed: money(line.allowedAmount),
      paid: money(line.paidAmount),
      patientResponsibility: money(line.patientResponsibility),
      reasonCodes: adjustmentReasonCodeEntries(line).map((c) => (c.description ? `${c.code}: ${c.description}` : c.code)),
      remarkCodes: remarkCodeEntries(line).map((c) => (c.description ? `${c.code}: ${c.description}` : c.code)),
    };
  });

  const datesOfService: string[] = [];
  for (const d of [...serviceLines.map((l) => l.dateOfService), ...remittanceLines.map((l) => l.serviceDate)]) {
    if (d && !datesOfService.includes(d)) datesOfService.push(d);
  }
  datesOfService.sort();

  const supportingDocs = (Array.isArray(appeal.supportingDocs) ? appeal.supportingDocs : [])
    .map((doc: any) => ({ name: text(typeof doc === 'string' ? doc : doc?.name), type: text(doc?.type) }))
    .filter((doc: { name: string | null }): doc is { name: string; type: string | null } => doc.name != null);

  const deadlineDate = dateOnly(appeal.deadlineDate);
  const patientName = [text(patient?.firstName), text(patient?.lastName)].filter(Boolean).join(' ');

  return {
    appealId: appeal.id,
    appealLevel: String(appeal.appealLevel ?? 'initial').replace(/_/g, ' '),
    notReady,
    letter,
    practice: {
      name: text(practice?.name) ?? 'Practice',
      npi: text(practice?.npi),
      address: text(practice?.address),
      phone: text(practice?.phone),
    },
    claim: {
      claimNumber: text(claim.claimNumber) ?? String(claim.id),
      patientName: patientName || 'Unknown',
      memberId: text(patient?.insuranceId),
      dateOfBirth: dateOnly(patient?.dateOfBirth),
      payerName: text(patient?.insuranceProvider) ?? remittanceLines.find((l) => l.payerName)?.payerName ?? null,
      datesOfService,
      totalBilled: money(claim.totalAmount) ?? 0,
      paidToDate: money(claim.paidAmount) ?? 0,
      appealedAmount: money(appeal.appealedAmount),
      denialReason: text(claim.denialReason),
      denialDate: dateOnly(appeal.denialDate),
      authorizationNumber: text(claim.authorizationNumber),
    },
    deadline: deadlineDate ? { date: deadlineDate, basis: describeDeadlineBasis(appeal) ?? null } : null,
    serviceLines,
    remittanceLines,
    supportingDocs,
    generatedOn: input.generatedOn,
  };
}

/** The file name the packet downloads as. Carries no patient name. */
export function appealPacketFileName(content: Pick<AppealPacketContent, 'appealId' | 'claim' | 'notReady'>): string {
  const claim = content.claim.claimNumber.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'claim';
  return `appeal-${content.appealId}-${claim}${content.notReady.length ? '-DRAFT' : ''}.pdf`;
}

/**
 * Read everything the packet prints for one appeal. Returns null when the
 * appeal's claim is not this practice's.
 */
export async function loadAppealPacket(practiceId: number, appeal: any, generatedOn: string): Promise<AppealPacketContent | null> {
  if (!appeal || appeal.practiceId !== practiceId) return null;
  const claim = await storage.getClaim(appeal.claimId);
  if (!claim || claim.practiceId !== practiceId) return null;

  const s = storage as any;
  const patient = claim.patientId ? await storage.getPatient(claim.patientId) : null;
  const practice = await storage.getPractice(practiceId);

  const rawLines: any[] = (await storage.getClaimLineItems(claim.id)) || [];
  const codeMap = async (needed: boolean, load: unknown) => {
    const map = new Map<number, { code: string; description: string }>();
    if (!needed || typeof load !== 'function') return map;
    for (const row of (await (load as () => Promise<any[]>).call(storage)) || []) {
      if (row?.id != null && row?.code) map.set(row.id, { code: String(row.code), description: String(row.description ?? '') });
    }
    return map;
  };
  const cpt = await codeMap(rawLines.some((l) => l.cptCodeId != null), s.getCptCodes);
  const icd = await codeMap(rawLines.some((l) => l.icd10CodeId != null), s.getIcd10Codes);
  const lineItems = rawLines.map((l) => ({
    dateOfService: l.dateOfService,
    cptCode: l.cptCodeId != null ? cpt.get(l.cptCodeId)?.code ?? null : null,
    cptDescription: l.cptCodeId != null ? cpt.get(l.cptCodeId)?.description ?? null : null,
    modifier: l.modifier,
    icd10Code: l.icd10CodeId != null ? icd.get(l.icd10CodeId)?.code ?? null : null,
    units: l.units,
    amount: l.amount,
  }));

  // The payer's own lines for this claim. The join carries the practice id:
  // a line is only this practice's if its remittance is.
  const remittanceLines = await db
    .select({
      receivedDate: remittanceAdvice.receivedDate,
      checkDate: remittanceAdvice.checkDate,
      payerName: remittanceAdvice.payerName,
      checkNumber: remittanceAdvice.checkNumber,
      payerClaimId: remittanceLineItems.payerClaimId,
      serviceDate: remittanceLineItems.serviceDate,
      cptCode: remittanceLineItems.cptCode,
      claimStatusCode: remittanceLineItems.claimStatusCode,
      chargedAmount: remittanceLineItems.chargedAmount,
      allowedAmount: remittanceLineItems.allowedAmount,
      paidAmount: remittanceLineItems.paidAmount,
      patientResponsibility: remittanceLineItems.patientResponsibility,
      adjustmentReasonCodes: remittanceLineItems.adjustmentReasonCodes,
      remarkCodes: remittanceLineItems.remarkCodes,
    })
    .from(remittanceLineItems)
    .innerJoin(remittanceAdvice, eq(remittanceLineItems.remittanceId, remittanceAdvice.id))
    .where(and(eq(remittanceAdvice.practiceId, practiceId), eq(remittanceLineItems.claimId, claim.id)))
    .orderBy(asc(remittanceAdvice.receivedDate), asc(remittanceLineItems.id));

  return buildAppealPacketContent({ appeal, claim, patient, practice, lineItems, remittanceLines, generatedOn });
}

// ─── Drawing ─────────────────────────────────────────────────────────────

const MARGIN = 60;
const PAGE_WIDTH = 612;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;

/**
 * The built-in PDF fonts cover Windows-1252 only. Anything outside it would
 * print as a wrong glyph, so the common ones are spelled out and the rest
 * become "?" where a reader will see that something was there.
 */
export function pdfSafeText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .replace(/[→➔⟶]/g, '->')
    .replace(/[←]/g, '<-')
    .replace(/[✓✔]/g, 'x')
    .replace(/[☐]/g, '[ ]')
    .replace(/[☑☒]/g, '[x]')
    .replace(/[   ]/g, ' ')
    .replace(/[​-‍﻿]/g, '')
    .replace(/[−]/g, '-')
    .replace(/[^\n -~¡-ÿ–—‘’“”•…€™]/g, '?');
}

const usd = (n: number | null): string => (n == null ? '-' : `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2)}`);

/**
 * Draw the packet. Resolves with the finished PDF. `compress: false` leaves
 * the page text readable in the file, which is how the tests read it back.
 */
export function renderAppealPacketPdf(content: AppealPacketContent, opts: { compress?: boolean } = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const draft = content.notReady.length > 0;
    const doc = new PDFDocument({
      size: 'LETTER',
      compress: opts.compress !== false,
      margins: { top: MARGIN, bottom: 70, left: MARGIN, right: MARGIN },
      bufferPages: true,
      info: {
        Title: `Appeal #${content.appealId} - claim ${pdfSafeText(content.claim.claimNumber)}`,
        Author: pdfSafeText(content.practice.name),
      },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const rule = () => {
      doc.strokeColor('#cbd5e1').lineWidth(0.5).moveTo(MARGIN, doc.y).lineTo(PAGE_WIDTH - MARGIN, doc.y).stroke();
      doc.moveDown(0.6);
    };
    const heading = (title: string) => {
      doc.font('Helvetica-Bold').fontSize(13).fillColor('#0f172a').text(pdfSafeText(title));
      doc.moveDown(0.3);
      rule();
      doc.font('Helvetica').fontSize(10);
    };
    const subheading = (title: string) => {
      doc.moveDown(0.6);
      doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#0f172a').text(pdfSafeText(title));
      doc.moveDown(0.2);
      doc.font('Helvetica').fontSize(10);
    };
    const field = (label: string, value: string | null | undefined) => {
      if (value == null || value === '') return;
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#475569').text(`${pdfSafeText(label)}: `, { continued: true });
      doc.font('Helvetica').fillColor('#0f172a').text(pdfSafeText(value));
    };
    const para = (value: string, opts: { color?: string; size?: number } = {}) => {
      doc.font('Helvetica').fontSize(opts.size ?? 10).fillColor(opts.color ?? '#0f172a').text(pdfSafeText(value), { lineGap: 2 });
    };

    // ── 1. The letter ────────────────────────────────────────────────
    if (draft) {
      doc.font('Helvetica-Bold').fontSize(12).fillColor('#b91c1c').text('DRAFT - NOT READY TO SEND');
      doc.font('Helvetica').fontSize(9.5).fillColor('#7f1d1d');
      for (const reason of content.notReady) doc.text(`- ${pdfSafeText(reason)}`, { lineGap: 1 });
      doc.moveDown(0.6);
      rule();
    }
    if (content.letter) {
      const paragraphs = pdfSafeText(content.letter).split(/\n\s*\n/);
      doc.font('Helvetica').fontSize(10.5).fillColor('#0f172a');
      paragraphs.forEach((p, i) => {
        doc.text(p.replace(/\s+$/g, ''), { align: 'left', lineGap: 2 });
        if (i < paragraphs.length - 1) doc.moveDown(0.6);
      });
    } else {
      para('No appeal letter has been written for this appeal.', { color: '#7f1d1d' });
    }

    // ── 2. Claim summary ─────────────────────────────────────────────
    doc.addPage();
    heading('Enclosure 1: Claim summary');
    const c = content.claim;
    field('Billing provider', [content.practice.name, content.practice.npi ? `NPI ${content.practice.npi}` : null].filter(Boolean).join(', '));
    field('Provider address', content.practice.address);
    field('Provider phone', content.practice.phone);
    doc.moveDown(0.4);
    field('Patient', c.patientName);
    field('Date of birth', c.dateOfBirth);
    field('Member ID', c.memberId);
    field('Payer', c.payerName);
    doc.moveDown(0.4);
    field('Claim number', c.claimNumber);
    field('Dates of service', c.datesOfService.join(', '));
    field('Authorization number', c.authorizationNumber);
    field('Total billed', usd(c.totalBilled));
    field('Paid to date', usd(c.paidToDate));
    field('Amount under appeal', c.appealedAmount != null ? usd(c.appealedAmount) : null);
    doc.moveDown(0.4);
    field('Appeal level', content.appealLevel);
    field('Denial date', c.denialDate);
    field('Denial reason on file', c.denialReason);
    if (content.deadline) field('Filing deadline', `${content.deadline.date}${content.deadline.basis ? ` (${content.deadline.basis})` : ''}`);

    subheading('Service lines as billed');
    if (content.serviceLines.length === 0) {
      para('No service lines are on file for this claim.', { color: '#475569' });
    } else {
      for (const line of content.serviceLines) {
        const code = [line.cptCode ?? 'code not on file', line.modifier ? `modifier ${line.modifier}` : null].filter(Boolean).join(', ');
        const lineText = [
          line.dateOfService,
          code,
          line.icd10Code ? `diagnosis ${line.icd10Code}` : null,
          `${line.units} unit${line.units === 1 ? '' : 's'}`,
          usd(line.amount),
        ]
          .filter(Boolean)
          .join('  |  ');
        para(lineText);
        if (line.cptDescription) para(line.cptDescription, { color: '#64748b', size: 9 });
        doc.moveDown(0.25);
      }
    }

    // ── 3. Remittance excerpt ────────────────────────────────────────
    doc.addPage();
    heading('Enclosure 2: Remittance advice for this claim');
    if (content.remittanceLines.length === 0) {
      para('No remittance advice is on file for this claim. Attach the denial notice or explanation of benefits the payer sent.', { color: '#475569' });
    } else {
      para('The lines below are taken from the payer\'s electronic remittance advice (835) as received.', { color: '#475569', size: 9 });
      for (const line of content.remittanceLines) {
        doc.moveDown(0.5);
        const from = [line.payerName, line.remittanceDate, line.checkNumber ? `check/EFT ${line.checkNumber}` : null].filter(Boolean).join('  |  ');
        doc.font('Helvetica-Bold').fontSize(10).fillColor('#0f172a').text(pdfSafeText(from || 'Remittance'));
        doc.font('Helvetica');
        field('Payer claim number', line.payerClaimId);
        field('Service', [line.serviceDate, line.cptCode].filter(Boolean).join('  |  ') || null);
        field('Claim status', line.claimStatus);
        field(
          'Amounts',
          [`charged ${usd(line.charged)}`, `allowed ${usd(line.allowed)}`, `paid ${usd(line.paid)}`, `patient responsibility ${usd(line.patientResponsibility)}`].join(', '),
        );
        if (line.reasonCodes.length) field('Adjustment reason codes', line.reasonCodes.join('; '));
        if (line.remarkCodes.length) field('Remark codes', line.remarkCodes.join('; '));
      }
    }

    // ── 4. Enclosures ────────────────────────────────────────────────
    doc.addPage();
    heading('Enclosure 3: Supporting documents');
    if (content.supportingDocs.length === 0) {
      para('No supporting documents are listed on this appeal. Attach the records the letter refers to behind this page.', { color: '#475569' });
    } else {
      para('Attached behind this page:', { color: '#475569', size: 9 });
      doc.moveDown(0.3);
      content.supportingDocs.forEach((docItem, i) => {
        para(`${i + 1}. ${docItem.name}${docItem.type ? ` (${docItem.type})` : ''}`);
      });
    }

    // ── Page footers ─────────────────────────────────────────────────
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i);
      // Written inside the bottom margin; lifting it keeps pdfkit from
      // starting a new page for the footer line.
      const bottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      const label = `Appeal #${content.appealId}  |  Claim ${pdfSafeText(content.claim.claimNumber)}  |  ${content.generatedOn}  |  Page ${i + 1} of ${range.count}`;
      doc.font('Helvetica').fontSize(8).fillColor(draft ? '#b91c1c' : '#64748b');
      doc.text(draft ? `DRAFT - NOT READY TO SEND  |  ${label}` : label, MARGIN, doc.page.height - 45, { width: CONTENT_WIDTH, align: 'center', lineBreak: false });
      doc.page.margins.bottom = bottom;
    }

    doc.end();
  });
}
