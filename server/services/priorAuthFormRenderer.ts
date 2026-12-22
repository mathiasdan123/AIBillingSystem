/**
 * Prior authorization request form (PDF).
 *
 * A filled, standard request form: member, payer, requesting provider, the
 * service asked for, and the supporting documents, followed by the letter of
 * medical necessity on its own page. Staff upload it to the payer's portal
 * or read from it while filling in the payer's own web form.
 *
 * This is TherapyBill's own layout. It is not any payer's proprietary form;
 * where a payer insists on its own form, the values here are the ones to
 * copy onto it.
 */

import PDFDocument from 'pdfkit';

export interface PriorAuthFormInput {
  generatedOn: string; // YYYY-MM-DD
  payer: {
    name: string | null;
    reviewOrganization?: string | null;
    submissionMethod?: string | null;
    referenceNumber?: string | null;
  };
  patient: {
    name: string;
    dateOfBirth: string | null;
    memberId: string | null;
    groupNumber?: string | null;
    subscriberName?: string | null;
    relationship?: string | null;
  };
  provider: {
    practiceName: string;
    npi: string | null;
    taxId: string | null;
    address: string | null;
    phone: string | null;
    email?: string | null;
    contactName?: string | null;
    contactTitle?: string | null;
  };
  service: {
    cptCode: string;
    cptDescription?: string | null;
    diagnosisCode: string;
    diagnosisDescription?: string | null;
    requestedUnits: number;
    startDate: string | null;
    endDate: string | null;
    frequency?: string | null;
    previousAuthorizationNumber?: string | null;
  };
  /** Each document the payer asks for or the practice is sending, and whether it is ready. */
  documents: Array<{ name: string; ready: boolean }>;
  /** Letter of medical necessity, printed on its own page when present. */
  letter?: string | null;
}

const LEFT = 54;
const RIGHT = 558;
const WIDTH = RIGHT - LEFT;
const INK = '#0f172a';
const MUTED = '#64748b';
const RULE = '#cbd5e1';
const BLANK = '—';

function show(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return BLANK;
  const s = String(value).trim();
  return s === '' ? BLANK : s;
}

/** YYYY-MM-DD as MM/DD/YYYY, the form payers expect. Anything else is shown as given. */
export function formatFormDate(value: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value ?? '');
  return m ? `${m[2]}/${m[3]}/${m[1]}` : show(value);
}

export async function renderPriorAuthForm(input: PriorAuthFormInput): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'LETTER',
      margins: { top: 54, bottom: 54, left: LEFT, right: 612 - RIGHT },
      info: {
        Title: 'Prior Authorization Request',
        Author: input.provider.practiceName,
        Producer: 'TherapyBill AI',
      },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const section = (title: string) => {
      doc.moveDown(0.9);
      doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(title.toUpperCase(), LEFT, doc.y, { characterSpacing: 0.6 });
      doc.moveDown(0.25);
      doc.strokeColor(RULE).lineWidth(0.75).moveTo(LEFT, doc.y).lineTo(RIGHT, doc.y).stroke();
      doc.moveDown(0.45);
    };

    /** A row of label/value cells laid out in equal columns. */
    const row = (cells: Array<[string, string]>) => {
      const colWidth = WIDTH / cells.length;
      const top = doc.y;
      let bottom = top;
      cells.forEach(([label, value], i) => {
        const x = LEFT + i * colWidth;
        doc.font('Helvetica').fontSize(7.5).fillColor(MUTED).text(label.toUpperCase(), x, top, { width: colWidth - 10 });
        doc.font('Helvetica').fontSize(10.5).fillColor(INK).text(value, x, doc.y + 1, { width: colWidth - 10 });
        bottom = Math.max(bottom, doc.y);
      });
      doc.y = bottom + 7;
      doc.x = LEFT;
    };

    // ── Title ───────────────────────────────────────────────────────
    doc.font('Helvetica-Bold').fontSize(16).fillColor(INK).text('Prior Authorization Request', LEFT, doc.y);
    doc.font('Helvetica').fontSize(9).fillColor(MUTED)
      .text(`${input.provider.practiceName} · Prepared ${formatFormDate(input.generatedOn)}`);

    // ── Payer ───────────────────────────────────────────────────────
    section('Health plan');
    row([
      ['Health plan', show(input.payer.name)],
      ['Reviewed by', show(input.payer.reviewOrganization)],
    ]);
    if (input.payer.referenceNumber) {
      row([['Payer reference number', show(input.payer.referenceNumber)]]);
    }

    // ── Member ──────────────────────────────────────────────────────
    section('Member');
    row([
      ['Patient name', show(input.patient.name)],
      ['Date of birth', formatFormDate(input.patient.dateOfBirth)],
    ]);
    row([
      ['Member ID', show(input.patient.memberId)],
      ['Group number', show(input.patient.groupNumber)],
    ]);
    if (input.patient.subscriberName || input.patient.relationship) {
      row([
        ['Subscriber name', show(input.patient.subscriberName)],
        ['Patient’s relationship to subscriber', show(input.patient.relationship)],
      ]);
    }

    // ── Provider ────────────────────────────────────────────────────
    section('Requesting provider');
    row([
      ['Practice', show(input.provider.practiceName)],
      ['NPI', show(input.provider.npi)],
      ['Tax ID', show(input.provider.taxId)],
    ]);
    row([
      ['Address', show(input.provider.address)],
      ['Phone', show(input.provider.phone)],
    ]);
    row([
      ['Contact', show([input.provider.contactName, input.provider.contactTitle].filter(Boolean).join(', '))],
      ['Email', show(input.provider.email)],
    ]);

    // ── Service ─────────────────────────────────────────────────────
    section('Service requested');
    row([
      ['Procedure (CPT)', show([input.service.cptCode, input.service.cptDescription].filter(Boolean).join(' — '))],
      ['Diagnosis (ICD-10)', show([input.service.diagnosisCode, input.service.diagnosisDescription].filter(Boolean).join(' — '))],
    ]);
    row([
      ['Visits / units requested', show(input.service.requestedUnits)],
      ['Start date', formatFormDate(input.service.startDate)],
      ['End date', formatFormDate(input.service.endDate)],
    ]);
    row([
      ['Frequency', show(input.service.frequency)],
      ['Current authorization on file', show(input.service.previousAuthorizationNumber)],
    ]);

    // ── Documents ───────────────────────────────────────────────────
    section('Supporting documents');
    if (input.documents.length === 0) {
      doc.font('Helvetica').fontSize(10).fillColor(MUTED).text('None listed.', LEFT);
    } else {
      for (const item of input.documents) {
        const y = doc.y;
        doc.rect(LEFT, y + 1, 8, 8).lineWidth(0.75).strokeColor(INK).stroke();
        if (item.ready) {
          doc.moveTo(LEFT + 1.5, y + 5).lineTo(LEFT + 3.5, y + 7.5).lineTo(LEFT + 7, y + 2.5).lineWidth(1.2).strokeColor(INK).stroke();
        }
        doc.font('Helvetica').fontSize(10).fillColor(INK)
          .text(item.ready ? item.name : `${item.name} (not included)`, LEFT + 16, y, { width: WIDTH - 16 });
        doc.moveDown(0.25);
      }
    }

    // ── Signature ───────────────────────────────────────────────────
    doc.moveDown(1.6);
    if (doc.y > doc.page.height - 120) doc.addPage();
    const sigY = doc.y + 18;
    doc.strokeColor(INK).lineWidth(0.75).moveTo(LEFT, sigY).lineTo(LEFT + 260, sigY).stroke();
    doc.moveTo(LEFT + 300, sigY).lineTo(RIGHT, sigY).stroke();
    doc.font('Helvetica').fontSize(7.5).fillColor(MUTED)
      .text('SIGNATURE OF REQUESTING PROVIDER', LEFT, sigY + 4, { width: 260 });
    doc.text('DATE', LEFT + 300, sigY + 4, { width: 200 });

    // ── Letter ──────────────────────────────────────────────────────
    const letter = (input.letter ?? '').trim();
    if (letter !== '') {
      doc.addPage();
      doc.font('Helvetica-Bold').fontSize(13).fillColor(INK).text('Letter of Medical Necessity', LEFT, doc.y);
      doc.font('Helvetica').fontSize(9).fillColor(MUTED)
        .text(`${show(input.patient.name)} · Member ID ${show(input.patient.memberId)}`);
      doc.moveDown(0.8);
      doc.fillColor(INK);
      const paragraphs = letter.split(/\n\s*\n/);
      paragraphs.forEach((paragraph, i) => {
        doc.font('Helvetica').fontSize(10.5).text(paragraph.trim(), LEFT, doc.y, { width: WIDTH, lineGap: 2 });
        if (i < paragraphs.length - 1) doc.moveDown(0.6);
      });
    }

    doc.end();
  });
}

/**
 * The documents to list on the form: everything the payer asks for, marked
 * ready or not, then anything else the practice is sending.
 */
export function buildDocumentChecklist(
  required: string[] | null | undefined,
  attached: string[] | null | undefined,
): Array<{ name: string; ready: boolean }> {
  const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const attachedList = (attached ?? []).filter((s) => s.trim() !== '');
  const attachedKeys = new Set(attachedList.map(key));
  const out: Array<{ name: string; ready: boolean }> = [];
  const seen = new Set<string>();
  for (const name of required ?? []) {
    if (name.trim() === '' || seen.has(key(name))) continue;
    seen.add(key(name));
    out.push({ name, ready: attachedKeys.has(key(name)) });
  }
  for (const name of attachedList) {
    if (seen.has(key(name))) continue;
    seen.add(key(name));
    out.push({ name, ready: true });
  }
  return out;
}
