/**
 * SOAP save operations.
 *
 * One Save click on the SOAP notes page stores a treatment session, its note
 * and (when the accuracy review produced one) a draft claim. The browser
 * retries a request whose answer it did not receive, so the same click can
 * reach the server more than once. Each click therefore carries an operation
 * key minted by the browser, and this module makes the stored result a
 * function of that key:
 *
 *  - the key row is inserted first, inside the same transaction as the
 *    session and note, under a unique index on (practice_id, operation_key).
 *    A second request with the same key waits on that index until the first
 *    one commits or rolls back, so it either finds the finished operation or
 *    proceeds as the only writer -- never both;
 *  - a repeated request is answered from the stored row (a replay), after the
 *    caller, practice, patient and creator have been checked again;
 *  - the draft claim is written under a savepoint: a failure there rolls back
 *    the claim only, and the session and note still commit;
 *  - goal links are a separate request. With an operation key they are bound
 *    to the selection that was written, so the same selection replays and a
 *    different one is refused once links are committed.
 *
 * What is stored about the content is a keyed hash only (HMAC-SHA-256). The
 * hashing key is derived from PHI_ENCRYPTION_KEY under a fixed label of its
 * own, so the encryption key itself is never used as a MAC key and neither
 * value is logged or returned.
 */
import crypto from 'crypto';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db';
import {
  claimLineItems,
  claims,
  cptCodes,
  icd10Codes,
  patients,
  soapNoteGoalProgress,
  soapNotes,
  soapSaveOperations,
  treatmentGoals,
  treatmentSessions,
  type SoapNoteGoalProgress,
  type SoapSaveOperation,
} from '@shared/schema';
import { storage } from '../storage';
import { cache, CacheKeys } from './cacheService';
import { encryptSoapNoteRecord, encryptTreatmentSessionRecord } from './phiEncryptionService';
import logger from './logger';

// How long a request waits for another request holding the same operation
// key (or the same operation row) before it answers "in progress". Kept well
// under the 30 s statement timeout so the wait ends in a typed answer.
const LOCK_TIMEOUT_MS = 10_000;

// Postgres: lock_not_available (raised when lock_timeout expires).
const PG_LOCK_NOT_AVAILABLE = '55P03';

/** The Postgres error code of a failed query, through Drizzle's wrapper if present. */
function pgErrorCode(error: unknown): string | undefined {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  if (typeof e?.code === 'string') return e.code;
  if (typeof e?.cause?.code === 'string') return e.cause.code;
  return undefined;
}

// ==================== OPERATION KEY ====================

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when the value is a UUID in its canonical text form. */
export function isOperationKey(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

// ==================== FINGERPRINTS ====================

// Fixed label for deriving the fingerprint key. Changing it changes every
// fingerprint, so stored operations would stop recognising their own content.
const FINGERPRINT_KEY_LABEL = 'therapybill/soap-save-operation/fingerprint-key/v1';

/**
 * The HMAC key for fingerprints: HKDF-SHA-256 over PHI_ENCRYPTION_KEY with
 * the label above. Derived on each use, never stored, logged or returned.
 */
function fingerprintKey(): Buffer {
  const hex = process.env.PHI_ENCRYPTION_KEY;
  if (!hex || hex.length !== 64 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error('PHI_ENCRYPTION_KEY is not configured; a save operation cannot be fingerprinted');
  }
  const derived = crypto.hkdfSync('sha256', Buffer.from(hex, 'hex'), Buffer.alloc(0), FINGERPRINT_KEY_LABEL, 32);
  return Buffer.from(derived);
}

/** JSON with object keys in sorted order and undefined members dropped. */
function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const members = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value);
}

function keyedFingerprint(purpose: string, scope: { practiceId: number; operationKey: string }, content: unknown): string {
  // The practice and operation key are part of the hashed message, so the
  // same content saved under two keys gives two unrelated fingerprints.
  return crypto
    .createHmac('sha256', fingerprintKey())
    .update(`${purpose}\n${scope.practiceId}\n${scope.operationKey.toLowerCase()}\n${canonicalJson(content)}`)
    .digest('hex');
}

/**
 * Fingerprint of what a save request asks to store: the patient and the
 * allow-listed session and note fields. Goal selections and the output of the
 * accuracy review are not part of it.
 */
export function fingerprintSoapSave(
  scope: { practiceId: number; operationKey: string },
  content: { patientId: number; session: Record<string, unknown>; note: Record<string, unknown> },
): string {
  return keyedFingerprint('soap-save/note/v1', scope, content);
}

export interface GoalLinkSelectionEntry {
  goalId: unknown;
  progressNote: unknown;
  progressPercentage: unknown;
}

/**
 * Fingerprint of a goal selection: each goal with its progress note and
 * percentage, in an order that does not depend on how the request listed them.
 */
export function fingerprintGoalSelection(
  scope: { practiceId: number; operationKey: string },
  entries: GoalLinkSelectionEntry[],
): string {
  const canonical = entries
    .map((e) => canonicalJson({ goalId: e.goalId, progressNote: e.progressNote, progressPercentage: e.progressPercentage }))
    .sort();
  return keyedFingerprint('soap-save/goal-links/v1', scope, canonical);
}

// ==================== CODE REFERENCES ====================

/**
 * Whether the session's procedure code and (when given) diagnosis code exist
 * as rows at all -- active or not. This is what the session table's foreign
 * keys accept, so a save that the unkeyed session route stored is not refused
 * here for a code that has since been made inactive or carries no active flag.
 * A missing row is the only thing reported, as a bad request instead of a
 * failed write.
 */
export async function findMissingSessionCodes(refs: { cptCodeId: number; icd10CodeId?: number }): Promise<{
  cptCode: boolean;
  icd10Code: boolean;
}> {
  const [cptRow] = await db.select({ id: cptCodes.id }).from(cptCodes).where(eq(cptCodes.id, refs.cptCodeId));
  let icdMissing = false;
  if (refs.icd10CodeId !== undefined) {
    const [icdRow] = await db.select({ id: icd10Codes.id }).from(icd10Codes).where(eq(icd10Codes.id, refs.icd10CodeId));
    icdMissing = !icdRow;
  }
  return { cptCode: !cptRow, icd10Code: icdMissing };
}

// ==================== SAVE ====================

export interface SoapSaveClaimSummary {
  id: number;
  claimNumber: string | null;
  totalAmount: string;
}

export type SoapSaveResult =
  | {
      outcome: 'saved';
      /** false for the request that stored the records, true for a repeat of it. */
      replayed: boolean;
      sessionId: number;
      soapNoteId: number;
      /** The draft claim stored with the note, when it still exists. */
      claim: SoapSaveClaimSummary | null;
      /** True when a draft claim was stored with the note and has since been removed. */
      claimRemoved: boolean;
      goalLinkState: string;
    }
  /** Another request with this key has not finished; nothing is known yet. Safe to repeat. */
  | { outcome: 'in_progress' }
  /** This key already saved a note with different content. */
  | { outcome: 'content_changed'; soapNoteId: number }
  /** This key saved a note that no longer exists. Nothing was written. */
  | { outcome: 'original_removed' }
  /** This key belongs to an operation the caller may not be told about. */
  | { outcome: 'key_unavailable' }
  /** The patient is not (or no longer) a current patient of the practice. */
  | { outcome: 'patient_not_found' };

export interface SoapSaveCaller {
  practiceId: number;
  userId: string;
  patientId: number;
  fingerprint: string;
}

/** A draft claim worked out before the transaction; only inserts remain. */
export interface SoapSaveClaimDraft {
  claimNumber: string;
  aiReviewNotes: string;
  icd10CodeId: number | null;
  dateOfService: string;
  lines: Array<{
    cptCodeId: number;
    units: number;
    rate: string;
    amount: string;
    modifier: string | null;
    notes: string | null;
  }>;
}

export interface SoapSaveRequest extends SoapSaveCaller {
  operationKey: string;
  /** Allow-listed session fields; practice, patient and therapist are set here. */
  session: Record<string, unknown>;
  /** Allow-listed note fields; the note's session is set here and no author is recorded. */
  note: Record<string, unknown>;
  claimDraft: SoapSaveClaimDraft | null;
}

/** The operation stored for this key in this practice, if any. */
export async function findSoapSaveOperation(practiceId: number, operationKey: string): Promise<SoapSaveOperation | undefined> {
  const [row] = await db
    .select()
    .from(soapSaveOperations)
    .where(and(eq(soapSaveOperations.practiceId, practiceId), eq(soapSaveOperations.operationKey, operationKey)));
  return row;
}

/**
 * Answer a request whose key already has a stored operation.
 *
 * The row was found by the caller's own practice and the key. Nothing about
 * it is returned until the remaining checks pass, in this order:
 *  1. the row was created by this user, for the patient named in this request;
 *  2. the saved note still exists and its session and patient are this
 *     practice's;
 *  3. only then is the content compared, and the saved note id is given back
 *     with either answer.
 */
export async function resolveSoapSaveReplay(operation: SoapSaveOperation, caller: SoapSaveCaller): Promise<SoapSaveResult> {
  if (operation.practiceId !== caller.practiceId
    || operation.createdBy !== caller.userId
    || operation.patientId !== caller.patientId) {
    return { outcome: 'key_unavailable' };
  }
  if (operation.soapNoteId == null || operation.sessionId == null) {
    // A committed row always carries both; treat anything else as unusable.
    return { outcome: 'key_unavailable' };
  }
  const ownership = await storage.getSoapNoteOwnership(operation.soapNoteId);
  if (!ownership) {
    return { outcome: 'original_removed' };
  }
  if (ownership.sessionPracticeId !== caller.practiceId || ownership.patientPracticeId !== caller.practiceId) {
    return { outcome: 'key_unavailable' };
  }
  if (operation.noteFingerprint !== caller.fingerprint) {
    return { outcome: 'content_changed', soapNoteId: operation.soapNoteId };
  }

  // The draft claim is reported as it is now. One that has been deleted since
  // is reported as removed; it is not created again.
  let claim: SoapSaveClaimSummary | null = null;
  if (operation.hadClaim && operation.claimId != null) {
    const [row] = await db
      .select({ id: claims.id, claimNumber: claims.claimNumber, totalAmount: claims.totalAmount })
      .from(claims)
      .where(and(eq(claims.id, operation.claimId), eq(claims.practiceId, caller.practiceId)));
    claim = row ?? null;
  }
  return {
    outcome: 'saved',
    replayed: true,
    sessionId: operation.sessionId,
    soapNoteId: operation.soapNoteId,
    claim,
    claimRemoved: !!operation.hadClaim && claim === null,
    goalLinkState: operation.goalLinkState ?? 'none',
  };
}

class OperationInProgress extends Error {}
class PatientUnavailable extends Error {}

type SaveTransactionResult =
  | { kind: 'saved'; result: SoapSaveResult }
  | { kind: 'existing'; operation: SoapSaveOperation | undefined };

/**
 * Store the session, the note and (when a draft was prepared) the claim for
 * one operation key, or answer from the operation already stored for it.
 */
export async function saveSoapOperation(request: SoapSaveRequest): Promise<SoapSaveResult> {
  const { practiceId, userId, patientId, operationKey } = request;

  let outcome: SaveTransactionResult;
  try {
    outcome = await db.transaction(async (tx: any): Promise<SaveTransactionResult> => {
      await tx.execute(sql`select set_config('lock_timeout', ${`${LOCK_TIMEOUT_MS}ms`}, true)`);

      // The patient must be a current patient of this practice when the
      // records are written. The shared lock holds that true until commit.
      // If something else holds the patient row past the lock wait, nothing
      // has been written and the request answers "in progress" like the other
      // lock waits, so it is safe to repeat.
      let patientRows: Array<{ id: number }>;
      try {
        patientRows = await tx
          .select({ id: patients.id })
          .from(patients)
          .where(and(eq(patients.id, patientId), eq(patients.practiceId, practiceId), isNull(patients.deletedAt)))
          .for('share');
      } catch (error) {
        if (pgErrorCode(error) === PG_LOCK_NOT_AVAILABLE) throw new OperationInProgress();
        throw error;
      }
      if (patientRows.length === 0) throw new PatientUnavailable();

      // Claim the key. A request already holding it makes this statement
      // wait until that request commits (nothing is inserted here) or rolls
      // back (this request becomes the writer).
      let claimed: Array<{ id: number }>;
      try {
        claimed = await tx
          .insert(soapSaveOperations)
          .values({ practiceId, patientId, operationKey, createdBy: userId, noteFingerprint: request.fingerprint })
          .onConflictDoNothing({ target: [soapSaveOperations.practiceId, soapSaveOperations.operationKey] })
          .returning({ id: soapSaveOperations.id });
      } catch (error) {
        if (pgErrorCode(error) === PG_LOCK_NOT_AVAILABLE) throw new OperationInProgress();
        throw error;
      }
      if (claimed.length === 0) {
        const [existing] = await tx
          .select()
          .from(soapSaveOperations)
          .where(and(eq(soapSaveOperations.practiceId, practiceId), eq(soapSaveOperations.operationKey, operationKey)));
        return { kind: 'existing', operation: existing };
      }
      const operationId = claimed[0].id;

      // The session is filed under the caller's practice, this patient and
      // the signed-in user as treating therapist.
      const [session] = await tx
        .insert(treatmentSessions)
        .values(encryptTreatmentSessionRecord({ ...request.session, practiceId, patientId, therapistId: userId }) as any)
        .returning({ id: treatmentSessions.id });

      // A note saved from the page records no author (signing fills it in)
      // and so never starts in the co-sign queue, as before.
      const [note] = await tx
        .insert(soapNotes)
        .values(encryptSoapNoteRecord({ ...request.note, sessionId: session.id, cosignStatus: 'not_required' }) as any)
        .returning({ id: soapNotes.id });

      // The draft claim is all-or-nothing on its own: the nested transaction
      // is a savepoint, so a failure here undoes the claim and its lines and
      // leaves the session and note to commit.
      let claim: SoapSaveClaimSummary | null = null;
      const draft = request.claimDraft;
      if (draft) {
        try {
          claim = await tx.transaction(async (sp: any) => {
            const [created] = await sp
              .insert(claims)
              .values({
                practiceId,
                patientId,
                sessionId: session.id,
                insuranceId: null,
                claimNumber: draft.claimNumber,
                totalAmount: '0.00',
                status: 'draft',
                aiReviewNotes: draft.aiReviewNotes,
              })
              .returning({ id: claims.id, claimNumber: claims.claimNumber });
            let total = 0;
            for (const line of draft.lines) {
              await sp.insert(claimLineItems).values({
                claimId: created.id,
                cptCodeId: line.cptCodeId,
                icd10CodeId: draft.icd10CodeId,
                units: line.units,
                rate: line.rate,
                amount: line.amount,
                dateOfService: draft.dateOfService,
                modifier: line.modifier,
                notes: line.notes,
              });
              total += parseFloat(line.amount || '0');
            }
            // The claim header equals the sum of its own lines.
            const totalAmount = total.toFixed(2);
            await sp.update(claims).set({ totalAmount, updatedAt: new Date() }).where(eq(claims.id, created.id));
            return { id: created.id, claimNumber: created.claimNumber, totalAmount };
          });
        } catch (claimError) {
          claim = null;
          logger.error('Draft claim could not be stored with the SOAP note; the note is saved without one', {
            error: claimError instanceof Error ? claimError.message : String(claimError),
          });
        }
      }

      await tx
        .update(soapSaveOperations)
        .set({ sessionId: session.id, soapNoteId: note.id, claimId: claim?.id ?? null, hadClaim: claim !== null })
        .where(eq(soapSaveOperations.id, operationId));

      return {
        kind: 'saved',
        result: {
          outcome: 'saved',
          replayed: false,
          sessionId: session.id,
          soapNoteId: note.id,
          claim,
          claimRemoved: false,
          goalLinkState: 'none',
        },
      };
    });
  } catch (error) {
    if (error instanceof OperationInProgress) return { outcome: 'in_progress' };
    if (error instanceof PatientUnavailable) return { outcome: 'patient_not_found' };
    throw error;
  }

  if (outcome.kind === 'existing') {
    // The key was claimed and committed by another request (possibly while
    // this one waited). If its row is gone again the patient was removed in
    // between; a repeat of this request will then be refused on the patient.
    if (!outcome.operation) return { outcome: 'in_progress' };
    return resolveSoapSaveReplay(outcome.operation, request);
  }

  if (outcome.result.outcome === 'saved' && outcome.result.claim) {
    // Same invalidation the claim storage functions perform; never a reason
    // to fail a save that has already committed.
    try {
      await cache.delPattern(CacheKeys.analyticsPattern(practiceId));
    } catch (cacheError) {
      logger.warn('Analytics cache invalidation failed after SOAP save', {
        error: cacheError instanceof Error ? cacheError.message : String(cacheError),
      });
    }
  }
  return outcome.result;
}

// ==================== GOAL LINKS ====================

export interface GoalLinkEntry {
  goalId: number;
  progressNote: string | null;
  progressPercentage: number | null;
}

async function insertGoalLinks(tx: any, soapNoteId: number, entries: GoalLinkEntry[]): Promise<SoapNoteGoalProgress[]> {
  const links: SoapNoteGoalProgress[] = [];
  for (const entry of entries) {
    const [created] = await tx.insert(soapNoteGoalProgress).values({ soapNoteId, ...entry }).returning();
    if (entry.progressPercentage != null) {
      await tx
        .update(treatmentGoals)
        .set({ progressPercentage: entry.progressPercentage, updatedAt: new Date() })
        .where(eq(treatmentGoals.id, entry.goalId));
    }
    links.push(created);
  }
  return links;
}

/**
 * Link already-validated goals to a note. Every link and every goal progress
 * update of the request is written in one transaction, so a failure part way
 * through leaves none of them.
 */
export async function writeGoalLinks(soapNoteId: number, entries: GoalLinkEntry[]): Promise<SoapNoteGoalProgress[]> {
  if (entries.length === 0) return [];
  return db.transaction(async (tx: any) => insertGoalLinks(tx, soapNoteId, entries));
}

export type GoalLinkOperationResult =
  /** The links of this request were written and bound to the operation. */
  | { outcome: 'written'; links: SoapNoteGoalProgress[] }
  /** The same selection was written before; nothing was written now. */
  | { outcome: 'replayed'; links: SoapNoteGoalProgress[] }
  /** Links are already committed for a different selection; nothing was written. */
  | { outcome: 'changed' }
  /** A goal in the selection may not be linked; nothing was written and the operation stays unbound. */
  | { outcome: 'goal_not_found' }
  /** No operation with this key saved this note for this user in this practice. */
  | { outcome: 'operation_not_found' }
  /** Another link request for the operation has not finished. Safe to repeat. */
  | { outcome: 'in_progress' };

/**
 * Link goals to the note an operation saved, once.
 *
 * The operation row is locked first, so two requests for one operation run
 * one after the other. `validate` is called only when no links are committed
 * yet; it returns the entries to write, or null when a goal is refused.
 */
export async function writeGoalLinksForOperation(params: {
  practiceId: number;
  userId: string;
  operationKey: string;
  soapNoteId: number;
  selectionFingerprint: string;
  validate: () => Promise<GoalLinkEntry[] | null>;
}): Promise<GoalLinkOperationResult> {
  try {
    return await db.transaction(async (tx: any): Promise<GoalLinkOperationResult> => {
      await tx.execute(sql`select set_config('lock_timeout', ${`${LOCK_TIMEOUT_MS}ms`}, true)`);

      let rows: SoapSaveOperation[];
      try {
        rows = await tx
          .select()
          .from(soapSaveOperations)
          .where(and(
            eq(soapSaveOperations.practiceId, params.practiceId),
            eq(soapSaveOperations.operationKey, params.operationKey),
          ))
          .for('update');
      } catch (error) {
        if (pgErrorCode(error) === PG_LOCK_NOT_AVAILABLE) throw new OperationInProgress();
        throw error;
      }
      const operation = rows[0];
      if (!operation || operation.createdBy !== params.userId || operation.soapNoteId !== params.soapNoteId) {
        return { outcome: 'operation_not_found' };
      }

      if (operation.goalLinkState === 'written') {
        if (operation.goalLinkFingerprint !== params.selectionFingerprint) {
          return { outcome: 'changed' };
        }
        const links = await tx
          .select()
          .from(soapNoteGoalProgress)
          .where(eq(soapNoteGoalProgress.soapNoteId, params.soapNoteId))
          .orderBy(asc(soapNoteGoalProgress.id));
        return { outcome: 'replayed', links };
      }

      const entries = await params.validate();
      if (entries === null) return { outcome: 'goal_not_found' };
      // Nothing to link: nothing is written and the operation stays unbound.
      if (entries.length === 0) return { outcome: 'written', links: [] };

      const links = await insertGoalLinks(tx, params.soapNoteId, entries);
      await tx
        .update(soapSaveOperations)
        .set({ goalLinkState: 'written', goalLinkCount: links.length, goalLinkFingerprint: params.selectionFingerprint })
        .where(eq(soapSaveOperations.id, operation.id));
      return { outcome: 'written', links };
    });
  } catch (error) {
    if (error instanceof OperationInProgress) return { outcome: 'in_progress' };
    throw error;
  }
}
