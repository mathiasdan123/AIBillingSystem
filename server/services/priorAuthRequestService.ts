/**
 * Prior authorization requests: payer requirements, the request itself, and
 * the follow-up until the payer decides.
 *
 * TherapyBill prepares the request (pre-send check, filled request form,
 * letter). A person at the practice sends it to the payer and records what
 * happened here; nothing in this file contacts a payer.
 *
 * Every read and write is scoped to the practice id it is given.
 */

import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import {
  priorAuthRequirements,
  priorAuthRequests,
  priorAuthRequestEvents,
  treatmentAuthorizations,
  patients,
  PRIOR_AUTH_REQUIRED_VALUES,
  PRIOR_AUTH_SUBMISSION_METHODS,
  type PriorAuthRequirement,
  type PriorAuthRequest,
} from '@shared/schema';
import { db } from '../db';
import { storage } from '../storage';
import { encryptField, decryptField } from './phiEncryptionService';
import logger from './logger';
import { buildDocumentChecklist, type PriorAuthFormInput } from './priorAuthFormRenderer';
import {
  addDays,
  checkPriorAuthRequest,
  daysBetween,
  followUpIntervalFor,
  matchRequirement,
  type CheckResult,
  type RequirementRule,
} from './priorAuthCheck';

/** A request the caller got wrong. `status` is the HTTP status to answer with. */
export class PriorAuthError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'PriorAuthError';
  }
}

const OPEN_STATUSES = ['submitted', 'pending_info'] as const;
const FINAL_STATUSES = ['approved', 'denied', 'withdrawn'] as const;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Today's date where the practice works, as YYYY-MM-DD. */
export function todayIso(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: process.env.TIMEZONE || 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

// ── Input cleaning ──────────────────────────────────────────────────

function text(value: unknown, max = 500): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed.slice(0, max);
}

function isoDate(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !ISO_DATE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new PriorAuthError(400, `${field} must be a date in YYYY-MM-DD form.`);
  }
  return value;
}

function positiveInt(value: unknown, field: string): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new PriorAuthError(400, `${field} must be a whole number above zero.`);
  }
  return n;
}

function stringList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new PriorAuthError(400, `${field} must be a list.`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const cleaned = text(item, 200);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out.slice(0, 40);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new PriorAuthError(400, `${field} must be one of: ${allowed.join(', ')}.`);
  }
  return value as T;
}

// ── Payer requirements ──────────────────────────────────────────────

function cleanRequirement(body: any, partial: boolean): Record<string, any> {
  const out: Record<string, any> = {};
  const has = (key: string) => body?.[key] !== undefined;

  if (!partial || has('payerName')) {
    const payerName = text(body?.payerName, 200);
    if (!payerName) throw new PriorAuthError(400, 'payerName is required.');
    out.payerName = payerName;
  }
  if (!partial || has('insuranceId')) out.insuranceId = positiveInt(body?.insuranceId, 'insuranceId');
  if (!partial || has('cptCode')) out.cptCode = text(body?.cptCode, 20)?.toUpperCase() ?? null;
  if (!partial || has('authRequired')) {
    out.authRequired = oneOf(body?.authRequired, PRIOR_AUTH_REQUIRED_VALUES, 'authRequired') ?? 'unknown';
  }
  if (!partial || has('visitThreshold')) out.visitThreshold = positiveInt(body?.visitThreshold, 'visitThreshold');
  if (!partial || has('requiredDocuments')) out.requiredDocuments = stringList(body?.requiredDocuments, 'requiredDocuments');
  if (!partial || has('submissionMethod')) {
    out.submissionMethod = oneOf(body?.submissionMethod, PRIOR_AUTH_SUBMISSION_METHODS, 'submissionMethod');
  }
  if (!partial || has('portalUrl')) {
    const url = text(body?.portalUrl, 500);
    if (url && !/^https?:\/\//i.test(url)) {
      throw new PriorAuthError(400, 'portalUrl must start with http:// or https://.');
    }
    out.portalUrl = url;
  }
  if (!partial || has('phone')) out.phone = text(body?.phone, 40);
  if (!partial || has('reviewOrganization')) out.reviewOrganization = text(body?.reviewOrganization, 200);
  if (!partial || has('typicalTurnaroundDays')) {
    out.typicalTurnaroundDays = positiveInt(body?.typicalTurnaroundDays, 'typicalTurnaroundDays');
  }
  if (!partial || has('followUpIntervalDays')) {
    out.followUpIntervalDays = positiveInt(body?.followUpIntervalDays, 'followUpIntervalDays');
  }
  if (!partial || has('notes')) out.notes = text(body?.notes, 4000);
  if (!partial || has('lastVerifiedDate')) out.lastVerifiedDate = isoDate(body?.lastVerifiedDate, 'lastVerifiedDate');
  return out;
}

async function assertInsuranceExists(insuranceId: number | null | undefined): Promise<void> {
  if (insuranceId == null) return;
  const insurance = await storage.getInsurance(insuranceId);
  if (!insurance) throw new PriorAuthError(404, 'Insurance not found');
}

export async function listRequirements(practiceId: number): Promise<PriorAuthRequirement[]> {
  return db
    .select()
    .from(priorAuthRequirements)
    .where(eq(priorAuthRequirements.practiceId, practiceId))
    .orderBy(asc(priorAuthRequirements.payerName), asc(priorAuthRequirements.cptCode));
}

export async function createRequirement(practiceId: number, userId: string | null, body: any): Promise<PriorAuthRequirement> {
  const values = cleanRequirement(body, false);
  await assertInsuranceExists(values.insuranceId);
  const [row] = await db
    .insert(priorAuthRequirements)
    .values({ ...values, practiceId, createdBy: userId })
    .returning();
  logger.info('Prior auth requirement created', { practiceId, requirementId: row.id });
  return row;
}

export async function updateRequirement(id: number, practiceId: number, body: any): Promise<PriorAuthRequirement> {
  const values = cleanRequirement(body, true);
  await assertInsuranceExists(values.insuranceId);
  const [row] = await db
    .update(priorAuthRequirements)
    .set({ ...values, updatedAt: new Date() })
    .where(and(eq(priorAuthRequirements.id, id), eq(priorAuthRequirements.practiceId, practiceId)))
    .returning();
  if (!row) throw new PriorAuthError(404, 'Requirement not found');
  logger.info('Prior auth requirement updated', { practiceId, requirementId: id });
  return row;
}

export async function deleteRequirement(id: number, practiceId: number): Promise<void> {
  const deleted = await db
    .delete(priorAuthRequirements)
    .where(and(eq(priorAuthRequirements.id, id), eq(priorAuthRequirements.practiceId, practiceId)))
    .returning({ id: priorAuthRequirements.id });
  if (deleted.length === 0) throw new PriorAuthError(404, 'Requirement not found');
  logger.info('Prior auth requirement deleted', { practiceId, requirementId: id });
}

function toRule(row: PriorAuthRequirement): RequirementRule {
  return {
    id: row.id,
    insuranceId: row.insuranceId ?? null,
    payerName: row.payerName,
    cptCode: row.cptCode ?? null,
    authRequired: row.authRequired,
    visitThreshold: row.visitThreshold ?? null,
    requiredDocuments: Array.isArray(row.requiredDocuments) ? row.requiredDocuments : null,
    submissionMethod: row.submissionMethod ?? null,
    portalUrl: row.portalUrl ?? null,
    phone: row.phone ?? null,
    reviewOrganization: row.reviewOrganization ?? null,
    typicalTurnaroundDays: row.typicalTurnaroundDays ?? null,
    followUpIntervalDays: row.followUpIntervalDays ?? null,
    notes: row.notes ?? null,
    lastVerifiedDate: row.lastVerifiedDate ?? null,
  };
}

// ── Requests ────────────────────────────────────────────────────────

/** A request as the screens see it: letter decrypted, patient named. */
export interface PriorAuthRequestView extends Omit<PriorAuthRequest, 'letterEnc'> {
  patientName: string;
  hasLetter: boolean;
  /** Present on a single request; left out of lists. */
  letter?: string | null;
  /** Days past the follow-up date; 0 when due today, negative when not yet due, null with no date. */
  daysOverdue: number | null;
}

export interface PriorAuthEventView {
  id: number;
  eventType: string;
  note: string | null;
  contactMethod: string | null;
  createdBy: string | null;
  createdAt: Date | null;
}

function toView(row: PriorAuthRequest, patientName: string, today: string, withLetter: boolean): PriorAuthRequestView {
  const { letterEnc, ...rest } = row;
  const open = (OPEN_STATUSES as readonly string[]).includes(row.status);
  return {
    ...rest,
    patientName,
    hasLetter: letterEnc != null,
    ...(withLetter ? { letter: decryptField(letterEnc as any) } : {}),
    daysOverdue: open && row.nextFollowUpDate ? daysBetween(row.nextFollowUpDate, today) : null,
  };
}

async function patientNames(ids: number[]): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: patients.id, firstName: patients.firstName, lastName: patients.lastName })
    .from(patients)
    .where(inArray(patients.id, ids));
  return new Map(rows.map((p: any) => [p.id, `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim()]));
}

async function loadRow(id: number, practiceId: number): Promise<PriorAuthRequest> {
  const [row] = await db
    .select()
    .from(priorAuthRequests)
    .where(and(eq(priorAuthRequests.id, id), eq(priorAuthRequests.practiceId, practiceId)));
  if (!row) throw new PriorAuthError(404, 'Request not found');
  return row;
}

/** The patient, only when they belong to this practice. */
async function loadPatient(patientId: number, practiceId: number): Promise<any> {
  const patient = await storage.getPatient(patientId);
  if (!patient || patient.practiceId !== practiceId) throw new PriorAuthError(404, 'Patient not found');
  return patient;
}

async function addEvent(
  runner: any,
  event: { requestId: number; practiceId: number; eventType: string; note?: string | null; contactMethod?: string | null; createdBy: string | null },
): Promise<void> {
  await runner.insert(priorAuthRequestEvents).values({
    requestId: event.requestId,
    practiceId: event.practiceId,
    eventType: event.eventType,
    noteEnc: encryptField(event.note ?? null),
    contactMethod: event.contactMethod ?? null,
    createdBy: event.createdBy,
  });
}

function cleanRequestFields(body: any, partial: boolean): Record<string, any> {
  const out: Record<string, any> = {};
  const has = (key: string) => body?.[key] !== undefined;

  if (!partial || has('cptCode')) {
    const cptCode = text(body?.cptCode, 20)?.toUpperCase();
    if (!cptCode) throw new PriorAuthError(400, 'cptCode is required.');
    out.cptCode = cptCode;
  }
  if (!partial || has('diagnosisCode')) {
    const diagnosisCode = text(body?.diagnosisCode, 20)?.toUpperCase();
    if (!diagnosisCode) throw new PriorAuthError(400, 'diagnosisCode is required.');
    out.diagnosisCode = diagnosisCode;
  }
  if (!partial || has('requestedUnits')) {
    const units = positiveInt(body?.requestedUnits, 'requestedUnits');
    if (units === null) throw new PriorAuthError(400, 'requestedUnits is required.');
    out.requestedUnits = units;
  }
  if (!partial || has('requestedStartDate')) out.requestedStartDate = isoDate(body?.requestedStartDate, 'requestedStartDate');
  if (!partial || has('requestedEndDate')) out.requestedEndDate = isoDate(body?.requestedEndDate, 'requestedEndDate');
  if (!partial || has('frequency')) out.frequency = text(body?.frequency, 200);
  if (!partial || has('payerName')) out.payerName = text(body?.payerName, 200);
  if (!partial || has('insuranceId')) out.insuranceId = positiveInt(body?.insuranceId, 'insuranceId');
  if (!partial || has('attachedDocuments')) out.attachedDocuments = stringList(body?.attachedDocuments, 'attachedDocuments');
  if (has('letter')) {
    const letter = typeof body.letter === 'string' ? body.letter.trim().slice(0, 40_000) : '';
    out.letterEnc = letter === '' ? null : encryptField(letter);
  }
  return out;
}

export async function createRequest(practiceId: number, userId: string | null, body: any): Promise<PriorAuthRequestView> {
  const patientId = positiveInt(body?.patientId, 'patientId');
  if (patientId === null) throw new PriorAuthError(400, 'patientId is required.');
  const patient = await loadPatient(patientId, practiceId);
  const values = cleanRequestFields(body, false);
  await assertInsuranceExists(values.insuranceId);
  if (!values.payerName) values.payerName = text(patient.insuranceProvider, 200);

  const row: PriorAuthRequest = await db.transaction(async (tx: any) => {
    const [created] = await tx
      .insert(priorAuthRequests)
      .values({ ...values, practiceId, patientId, status: 'draft', createdBy: userId })
      .returning();
    await addEvent(tx, { requestId: created.id, practiceId, eventType: 'created', createdBy: userId });
    return created;
  });
  logger.info('Prior auth request created', { practiceId, requestId: row.id });
  return toView(row, `${patient.firstName ?? ''} ${patient.lastName ?? ''}`.trim(), todayIso(), true);
}

export async function updateRequest(id: number, practiceId: number, body: any): Promise<PriorAuthRequestView> {
  const existing = await loadRow(id, practiceId);
  if ((FINAL_STATUSES as readonly string[]).includes(existing.status)) {
    throw new PriorAuthError(409, 'This request has been decided and can no longer be changed.');
  }
  const values = cleanRequestFields(body, true);
  // Once sent, what was asked for is fixed; only the supporting material can change.
  if (existing.status !== 'draft') {
    for (const key of Object.keys(values)) {
      if (key !== 'attachedDocuments' && key !== 'letterEnc') {
        throw new PriorAuthError(409, 'This request has been sent. Only its documents and letter can be changed.');
      }
    }
  }
  await assertInsuranceExists(values.insuranceId);
  const [row] = await db
    .update(priorAuthRequests)
    .set({ ...values, updatedAt: new Date() })
    .where(and(eq(priorAuthRequests.id, id), eq(priorAuthRequests.practiceId, practiceId)))
    .returning();
  const names = await patientNames([row.patientId]);
  return toView(row, names.get(row.patientId) ?? '', todayIso(), true);
}

export async function getRequest(
  id: number,
  practiceId: number,
): Promise<{ request: PriorAuthRequestView; events: PriorAuthEventView[] }> {
  const row = await loadRow(id, practiceId);
  const [names, events] = await Promise.all([
    patientNames([row.patientId]),
    db
      .select()
      .from(priorAuthRequestEvents)
      .where(and(eq(priorAuthRequestEvents.requestId, id), eq(priorAuthRequestEvents.practiceId, practiceId)))
      .orderBy(asc(priorAuthRequestEvents.createdAt), asc(priorAuthRequestEvents.id)),
  ]);
  return {
    request: toView(row, names.get(row.patientId) ?? '', todayIso(), true),
    events: events.map((e: any) => ({
      id: e.id,
      eventType: e.eventType,
      note: decryptField(e.noteEnc),
      contactMethod: e.contactMethod ?? null,
      createdBy: e.createdBy ?? null,
      createdAt: e.createdAt ?? null,
    })),
  };
}

export async function listRequests(
  practiceId: number,
  filters: { patientId?: number; status?: string } = {},
): Promise<PriorAuthRequestView[]> {
  const conditions = [eq(priorAuthRequests.practiceId, practiceId)];
  if (filters.patientId) conditions.push(eq(priorAuthRequests.patientId, filters.patientId));
  if (filters.status) conditions.push(eq(priorAuthRequests.status, filters.status));
  const rows: PriorAuthRequest[] = await db
    .select()
    .from(priorAuthRequests)
    .where(and(...conditions))
    .orderBy(desc(priorAuthRequests.createdAt));
  const names = await patientNames(Array.from(new Set(rows.map((r) => r.patientId))));
  const today = todayIso();
  return rows.map((r) => toView(r, names.get(r.patientId) ?? '', today, false));
}

/**
 * Requests waiting on a payer, most overdue first. `dueOnly` keeps those whose
 * follow-up date is today or earlier (or missing).
 */
export async function getFollowUpQueue(
  practiceId: number,
  options: { dueOnly?: boolean; today?: string } = {},
): Promise<PriorAuthRequestView[]> {
  const today = options.today ?? todayIso();
  const rows: PriorAuthRequest[] = await db
    .select()
    .from(priorAuthRequests)
    .where(and(eq(priorAuthRequests.practiceId, practiceId), inArray(priorAuthRequests.status, [...OPEN_STATUSES])));
  const names = await patientNames(Array.from(new Set(rows.map((r) => r.patientId))));
  const views = rows.map((r) => toView(r, names.get(r.patientId) ?? '', today, false));
  const kept = options.dueOnly ? views.filter((v) => v.daysOverdue === null || v.daysOverdue >= 0) : views;
  // No date sorts first: a sent request with no follow-up date has nobody watching it.
  return kept.sort((a, b) => (b.daysOverdue ?? Number.MAX_SAFE_INTEGER) - (a.daysOverdue ?? Number.MAX_SAFE_INTEGER));
}

// ── Pre-send check ──────────────────────────────────────────────────

export async function runCheck(id: number, practiceId: number, today: string = todayIso()): Promise<CheckResult> {
  const row = await loadRow(id, practiceId);
  const [patient, practice, ruleRows, activeAuths, sameCode] = await Promise.all([
    loadPatient(row.patientId, practiceId),
    storage.getPractice(practiceId),
    listRequirements(practiceId),
    db
      .select()
      .from(treatmentAuthorizations)
      .where(
        and(
          eq(treatmentAuthorizations.practiceId, practiceId),
          eq(treatmentAuthorizations.patientId, row.patientId),
          eq(treatmentAuthorizations.status, 'active'),
        ),
      ),
    db
      .select({ id: priorAuthRequests.id, cptCode: priorAuthRequests.cptCode, status: priorAuthRequests.status })
      .from(priorAuthRequests)
      .where(
        and(
          eq(priorAuthRequests.practiceId, practiceId),
          eq(priorAuthRequests.patientId, row.patientId),
          inArray(priorAuthRequests.status, ['draft', ...OPEN_STATUSES]),
        ),
      ),
  ]);

  const payerName = row.payerName ?? patient.insuranceProvider ?? null;
  const rule = matchRequirement(ruleRows.map(toRule), {
    insuranceId: row.insuranceId,
    payerName,
    cptCode: row.cptCode,
  });

  return checkPriorAuthRequest({
    today,
    request: {
      id: row.id,
      cptCode: row.cptCode,
      diagnosisCode: row.diagnosisCode,
      requestedUnits: row.requestedUnits,
      requestedStartDate: row.requestedStartDate ?? null,
      requestedEndDate: row.requestedEndDate ?? null,
      attachedDocuments: Array.isArray(row.attachedDocuments) ? row.attachedDocuments : [],
      hasLetter: row.letterEnc != null,
    },
    patient: {
      firstName: patient.firstName ?? null,
      lastName: patient.lastName ?? null,
      dateOfBirth: patient.dateOfBirth ?? null,
      memberId: patient.insuranceId ?? null,
      payerName,
    },
    practice: {
      name: practice?.name ?? null,
      npi: (practice as any)?.npi ?? null,
      taxId: (practice as any)?.taxId ?? null,
      address: (practice as any)?.address ?? null,
      phone: (practice as any)?.phone ?? null,
    },
    rule,
    activeAuthorizations: activeAuths.map((a: any) => ({
      cptCode: a.cptCode ?? null,
      startDate: a.startDate,
      endDate: a.endDate,
      authorizationNumber: a.authorizationNumber ?? null,
    })),
    openRequests: sameCode,
  });
}

// ── Submit, follow up, decide ───────────────────────────────────────

/**
 * Record that a person sent the request to the payer. Refused while the
 * pre-send check still has blockers.
 */
export async function markSubmitted(
  id: number,
  practiceId: number,
  userId: string | null,
  body: any,
): Promise<PriorAuthRequestView> {
  const existing = await loadRow(id, practiceId);
  if (existing.status !== 'draft') {
    throw new PriorAuthError(409, 'Only a draft can be marked as sent.');
  }
  const today = todayIso();
  const check = await runCheck(id, practiceId, today);
  if (!check.ready) {
    throw new PriorAuthError(
      409,
      'This request is not ready to send. Fix the items marked as blocking first.',
      { findings: check.findings.filter((f) => f.severity === 'blocker') },
    );
  }

  const submissionMethod =
    oneOf(body?.submissionMethod, PRIOR_AUTH_SUBMISSION_METHODS, 'submissionMethod') ??
    oneOf(check.rule?.submissionMethod, PRIOR_AUTH_SUBMISSION_METHODS, 'submissionMethod');
  if (!submissionMethod) throw new PriorAuthError(400, 'submissionMethod is required.');
  const submittedDate = isoDate(body?.submittedDate, 'submittedDate') ?? today;
  if (daysBetween(today, submittedDate) > 0) {
    throw new PriorAuthError(400, 'submittedDate cannot be in the future.');
  }
  const nextFollowUpDate =
    isoDate(body?.nextFollowUpDate, 'nextFollowUpDate') ?? addDays(submittedDate, followUpIntervalFor(check.rule));

  const row: PriorAuthRequest = await db.transaction(async (tx: any) => {
    const [updated] = await tx
      .update(priorAuthRequests)
      .set({
        status: 'submitted',
        submissionMethod,
        submittedDate,
        payerReferenceNumber: text(body?.payerReferenceNumber, 100),
        nextFollowUpDate,
        updatedAt: new Date(),
      })
      .where(and(eq(priorAuthRequests.id, id), eq(priorAuthRequests.practiceId, practiceId), eq(priorAuthRequests.status, 'draft')))
      .returning();
    if (!updated) throw new PriorAuthError(409, 'Only a draft can be marked as sent.');
    await addEvent(tx, {
      requestId: id,
      practiceId,
      eventType: 'submitted',
      note: text(body?.note, 4000),
      contactMethod: submissionMethod,
      createdBy: userId,
    });
    return updated;
  });
  logger.info('Prior auth request marked as sent', { practiceId, requestId: id, submissionMethod });
  const names = await patientNames([row.patientId]);
  return toView(row, names.get(row.patientId) ?? '', today, true);
}

/**
 * Record a follow-up contact with the payer and set the next follow-up date.
 * outcome: still_pending (default) or info_requested (the payer asked for more).
 */
export async function recordFollowUp(
  id: number,
  practiceId: number,
  userId: string | null,
  body: any,
): Promise<PriorAuthRequestView> {
  const existing = await loadRow(id, practiceId);
  if (!(OPEN_STATUSES as readonly string[]).includes(existing.status)) {
    throw new PriorAuthError(409, 'Follow-ups can only be recorded on a request that is waiting on the payer.');
  }
  const outcome = oneOf(body?.outcome, ['still_pending', 'info_requested'] as const, 'outcome') ?? 'still_pending';
  const note = text(body?.note, 4000);
  if (!note) throw new PriorAuthError(400, 'note is required: say who you reached and what they said.');
  const today = todayIso();

  const ruleRows = await listRequirements(practiceId);
  const rule = matchRequirement(ruleRows.map(toRule), {
    insuranceId: existing.insuranceId,
    payerName: existing.payerName,
    cptCode: existing.cptCode,
  });
  const nextFollowUpDate = isoDate(body?.nextFollowUpDate, 'nextFollowUpDate') ?? addDays(today, followUpIntervalFor(rule));
  if (daysBetween(today, nextFollowUpDate) < 0) {
    throw new PriorAuthError(400, 'nextFollowUpDate cannot be in the past.');
  }

  const row: PriorAuthRequest = await db.transaction(async (tx: any) => {
    const [updated] = await tx
      .update(priorAuthRequests)
      .set({
        status: outcome === 'info_requested' ? 'pending_info' : 'submitted',
        lastFollowUpDate: today,
        nextFollowUpDate,
        followUpCount: existing.followUpCount + 1,
        ...(text(body?.payerReferenceNumber, 100) ? { payerReferenceNumber: text(body?.payerReferenceNumber, 100) } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(priorAuthRequests.id, id),
          eq(priorAuthRequests.practiceId, practiceId),
          inArray(priorAuthRequests.status, [...OPEN_STATUSES]),
        ),
      )
      .returning();
    if (!updated) throw new PriorAuthError(409, 'This request is no longer waiting on the payer.');
    await addEvent(tx, {
      requestId: id,
      practiceId,
      eventType: outcome === 'info_requested' ? 'info_requested' : 'follow_up',
      note,
      contactMethod: oneOf(body?.contactMethod, PRIOR_AUTH_SUBMISSION_METHODS, 'contactMethod'),
      createdBy: userId,
    });
    return updated;
  });
  logger.info('Prior auth follow-up recorded', { practiceId, requestId: id, outcome });
  const names = await patientNames([row.patientId]);
  return toView(row, names.get(row.patientId) ?? '', today, true);
}

/**
 * Record the payer's decision. An approval also creates the tracked
 * authorization (units, dates, number) so visits can be counted against it.
 */
export async function recordDecision(
  id: number,
  practiceId: number,
  userId: string | null,
  body: any,
): Promise<PriorAuthRequestView> {
  const existing = await loadRow(id, practiceId);
  const decision = oneOf(body?.decision, FINAL_STATUSES, 'decision');
  if (!decision) throw new PriorAuthError(400, 'decision is required: approved, denied or withdrawn.');
  if ((FINAL_STATUSES as readonly string[]).includes(existing.status)) {
    throw new PriorAuthError(409, 'A decision is already recorded for this request.');
  }
  if (existing.status === 'draft' && decision !== 'withdrawn') {
    throw new PriorAuthError(409, 'A draft has not been sent, so it cannot be approved or denied.');
  }
  const today = todayIso();
  const decisionDate = isoDate(body?.decisionDate, 'decisionDate') ?? today;
  if (daysBetween(today, decisionDate) > 0) throw new PriorAuthError(400, 'decisionDate cannot be in the future.');

  let approval: { authorizationNumber: string; authorizedUnits: number; startDate: string; endDate: string } | null = null;
  let deniedReason: string | null = null;
  if (decision === 'approved') {
    const authorizationNumber = text(body?.authorizationNumber, 100);
    if (!authorizationNumber) throw new PriorAuthError(400, 'authorizationNumber is required for an approval.');
    const authorizedUnits = positiveInt(body?.authorizedUnits, 'authorizedUnits') ?? existing.requestedUnits;
    const startDate = isoDate(body?.startDate, 'startDate') ?? existing.requestedStartDate;
    const endDate = isoDate(body?.endDate, 'endDate') ?? existing.requestedEndDate;
    if (!startDate || !endDate) throw new PriorAuthError(400, 'startDate and endDate are required for an approval.');
    if (daysBetween(startDate, endDate) < 0) throw new PriorAuthError(400, 'endDate is before startDate.');
    approval = { authorizationNumber, authorizedUnits, startDate, endDate };
  } else if (decision === 'denied') {
    deniedReason = text(body?.deniedReason, 4000);
    if (!deniedReason) throw new PriorAuthError(400, 'deniedReason is required for a denial.');
  }

  const row: PriorAuthRequest = await db.transaction(async (tx: any) => {
    let treatmentAuthorizationId: number | null = null;
    if (approval) {
      const [auth] = await tx
        .insert(treatmentAuthorizations)
        .values({
          practiceId,
          patientId: existing.patientId,
          insuranceId: existing.insuranceId ?? null,
          authorizationNumber: approval.authorizationNumber,
          diagnosisCode: existing.diagnosisCode,
          cptCode: existing.cptCode,
          authorizedUnits: approval.authorizedUnits,
          usedUnits: 0,
          startDate: approval.startDate,
          endDate: approval.endDate,
          status: 'active',
          requestedDate: existing.submittedDate ?? null,
          approvedDate: decisionDate,
        })
        .returning({ id: treatmentAuthorizations.id });
      treatmentAuthorizationId = auth.id;
    }
    const [updated] = await tx
      .update(priorAuthRequests)
      .set({
        status: decision,
        decisionDate,
        deniedReason,
        treatmentAuthorizationId,
        nextFollowUpDate: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(priorAuthRequests.id, id),
          eq(priorAuthRequests.practiceId, practiceId),
          eq(priorAuthRequests.status, existing.status),
        ),
      )
      .returning();
    // Someone else decided it between the read and the write: undo the authorization too.
    if (!updated) throw new PriorAuthError(409, 'A decision is already recorded for this request.');
    await addEvent(tx, { requestId: id, practiceId, eventType: decision, note: text(body?.note, 4000), createdBy: userId });
    return updated;
  });
  logger.info('Prior auth decision recorded', { practiceId, requestId: id, decision });
  const names = await patientNames([row.patientId]);
  return toView(row, names.get(row.patientId) ?? '', today, true);
}

// ── Request form ────────────────────────────────────────────────────

/** Everything the PDF request form prints, gathered for one request. */
export async function buildFormInput(id: number, practiceId: number): Promise<PriorAuthFormInput> {
  const row = await loadRow(id, practiceId);
  const [patient, practice, ruleRows, cptCodes, icdCodes, activeAuths] = await Promise.all([
    loadPatient(row.patientId, practiceId),
    storage.getPractice(practiceId),
    listRequirements(practiceId),
    storage.getCptCodes().catch(() => [] as any[]),
    storage.getIcd10Codes().catch(() => [] as any[]),
    db
      .select()
      .from(treatmentAuthorizations)
      .where(
        and(
          eq(treatmentAuthorizations.practiceId, practiceId),
          eq(treatmentAuthorizations.patientId, row.patientId),
          eq(treatmentAuthorizations.status, 'active'),
        ),
      ),
  ]);
  if (!practice) throw new PriorAuthError(404, 'Practice not found');

  const payerName = row.payerName ?? patient.insuranceProvider ?? null;
  const rule = matchRequirement(ruleRows.map(toRule), { insuranceId: row.insuranceId, payerName, cptCode: row.cptCode });
  const cpt = cptCodes.find((c: any) => c.code === row.cptCode);
  const icd = icdCodes.find((c: any) => c.code === row.diagnosisCode);
  const previous = activeAuths.find((a: any) => !a.cptCode || a.cptCode === row.cptCode);
  const subscriberName = [patient.insuranceSubscriberFirstName, patient.insuranceSubscriberLastName]
    .filter(Boolean)
    .join(' ');

  return {
    generatedOn: todayIso(),
    payer: {
      name: payerName,
      reviewOrganization: rule?.reviewOrganization ?? null,
      submissionMethod: row.submissionMethod ?? rule?.submissionMethod ?? null,
      referenceNumber: row.payerReferenceNumber ?? null,
    },
    patient: {
      name: `${patient.firstName ?? ''} ${patient.lastName ?? ''}`.trim(),
      dateOfBirth: patient.dateOfBirth ?? null,
      memberId: patient.insuranceId ?? null,
      groupNumber: patient.groupNumber ?? null,
      subscriberName: subscriberName || null,
      relationship: patient.insuranceRelationship ?? null,
    },
    provider: {
      practiceName: practice.name,
      npi: (practice as any).npi ?? null,
      taxId: (practice as any).taxId ?? null,
      address: (practice as any).address ?? null,
      phone: (practice as any).phone ?? null,
      email: (practice as any).email ?? null,
      contactName: (practice as any).ownerName ?? null,
      contactTitle: (practice as any).ownerTitle ?? null,
    },
    service: {
      cptCode: row.cptCode,
      cptDescription: cpt?.description ?? null,
      diagnosisCode: row.diagnosisCode,
      diagnosisDescription: icd?.description ?? null,
      requestedUnits: row.requestedUnits,
      startDate: row.requestedStartDate ?? null,
      endDate: row.requestedEndDate ?? null,
      frequency: row.frequency ?? null,
      previousAuthorizationNumber: previous?.authorizationNumber ?? null,
    },
    documents: buildDocumentChecklist(rule?.requiredDocuments, Array.isArray(row.attachedDocuments) ? row.attachedDocuments : []),
    letter: decryptField(row.letterEnc as any),
  };
}
