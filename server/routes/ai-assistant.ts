/**
 * AI Assistant Routes
 *
 * Handles:
 * - POST /api/ai/assistant - Chat with AI billing assistant
 * - GET /api/ai/assistant/status - Check if AI assistant is available
 */

import { appBaseUrlAtModuleLoad, appBaseUrlOr } from '../services/appBaseUrl';
import { Router, type Response } from 'express';
import Anthropic from '@anthropic-ai/sdk';
import { createAiClient, isAiConfigured } from '../services/aiProvider';
import { storage } from '../storage';
import { isAuthenticated } from '../replitAuth';
import { getUserPracticeContext } from '../services/practiceContext';
import { generateSoapNoteAndBilling } from '../services/aiSoapBillingService';
import { reviewDeniedClaims, suggestClaimCorrection } from '../services/denialReviewService';
import { reviewUnderpayments, draftUnderpaymentDispute } from '../services/underpaymentReviewService';
import {
  listPatientEvaluationsForAssistant,
  getEvaluationForAssistant,
  createDraftInitialEvaluationForAssistant,
  listPatientProgressNotesForAssistant,
  getProgressNoteForAssistant,
  getProgressNoteCadenceForAssistant,
} from '../services/clinicalDocAssistantTools';
import * as stripeService from '../services/stripeService';
import { db } from '../db';
import { decryptField } from '../services/phiEncryptionService';
import { getRedisClient, isRedisConfigured } from '../services/redisClient';
import { zonedInstant, zonedDateString, getBusinessTimeZone } from '../utils/timezone';
import { checkSoapNoteSigning, type SoapNoteSigningCheck } from '../utils/soapNoteSigning';
import {
  claims,
  patients,
  patientPlanDocuments,
  patientPlanBenefits,
  appeals,
  insurances,
  appointments,
  soapNotes,
  treatmentSessions,
  users,
} from '@shared/schema';
import { eq, and, desc, sql, ilike, lte, gte, isNotNull, inArray, isNull, or } from 'drizzle-orm';
import logger from '../services/logger';

const router = Router();

// ---------------------------------------------------------------------------
// Cost Optimization #1: Smart Model Routing
// Use cheaper Haiku for simple queries, Sonnet for complex ones
// ---------------------------------------------------------------------------
// Haiku 4.5 (released Oct 2025) — the previous ID `claude-haiku-4-20250414`
// was invalid and would have 404ed if requests ever reached the dispatch
// branches that used it. Pinned by date to avoid silent rollover.
const MODEL_HAIKU = 'claude-haiku-4-5-20251001';
// Sonnet 4.5 (alias) — `claude-sonnet-4-5` retires June 15, 2026.
// Using the dated alias for stability.
const MODEL_SONNET = 'claude-sonnet-4-5';

// Tools that require Sonnet's stronger reasoning capabilities
const SONNET_TOOLS = new Set([
  'create_patient',
  'submit_claim',
  'generate_soap_note',
  'generate_appeal_letter',
  'suggest_claim_correction',
  'create_appointment',
  'reschedule_appointment',
  'cancel_appointment',
  'batch_eligibility_check',
  'bulk_eligibility_by_filter',
  'review_underpayments',
  'draft_underpayment_dispute',
  'send_patient_portal_invite',
  'send_practice_link',
  'send_appointment_reminder',
  'get_claim_status',
  'create_invoice',
  'send_patient_payment_link',
  'summarize_recent_eobs',
  'check_plan_document_status',
  'get_appeal_outcomes',
  'get_provider_productivity',
]);

/**
 * Phase 4 — Tools that MUTATE real practice data and must require an explicit
 * user confirmation step before executing. The web chat surfaces a proposal
 * card; the user clicks Confirm or Cancel.
 *
 * Adding a new mutation tool? Put it in here. Drafts/reads/queries do NOT
 * belong (e.g. generate_appeal_letter returns text without persisting; it stays
 * auto-execute). When in doubt, add it — the worst case is one extra click.
 */
const MUTATION_TOOLS = new Set<string>([
  'create_patient',
  'update_patient_insurance',
  'sign_soap_note',
  'add_claim_line_item',
  'update_claim_line_item',
  'delete_claim_line_item',
  'create_appointment_self_pay_invoice',
  'update_notification_template',
  'create_appointment',
  'reschedule_appointment',
  'cancel_appointment',
  'check_in_appointment',
  'session_start',
  'session_end',
  'check_out_appointment',
  'mark_no_show',
  'send_patient_portal_invite',
  'send_practice_link',
  'send_appointment_reminder',
  'start_telehealth_visit',
  'submit_claim',
  'create_invoice',
  'send_patient_payment_link',
  'generate_soap_note',
  // Clinical documentation — starting a draft initial evaluation writes a
  // real row, so it always goes through the Confirm card. (Reads on the
  // eval/progress-note tools are NOT here; and there are deliberately no
  // tools that accept/finalize clinical content — see blancheToolParity.)
  'create_initial_evaluation',
  // Phase 5 — demo / practice mode
  'enable_demo_mode',
  'clear_demo_data',
  // Phase 5.1 — flip the is_demo flag on existing rows
  'mark_patients_as_demo',
  'unmark_demo_patients',
]);

/**
 * One-line, plain-English summary of what a proposed mutation will do.
 * Surfaced on the proposal card so the user knows what they're approving
 * without having to read the raw JSON args. Keep it specific and concrete —
 * "Send portal invite to Jane Doe (jane@example.com)" beats "Send portal
 * invite". Falls back to a generic phrasing if args don't include a name.
 */
export function summarizeProposal(toolName: string, args: Record<string, any>): string {
  const name = (() => {
    if (args.firstName || args.lastName) {
      return `${args.firstName ?? ''} ${args.lastName ?? ''}`.trim();
    }
    if (args.patientName) return String(args.patientName);
    return null;
  })();
  switch (toolName) {
    case 'create_patient':
      return name ? `Create patient ${name}` : 'Create a new patient';
    case 'update_soap_draft': {
      const sections = Object.keys(args).filter((k) => k !== 'patientId' && args[k] !== undefined);
      return `Save SOAP draft for patient ${args.patientId}${sections.length ? ` (${sections.join(', ')})` : ''}`;
    }
    case 'sign_soap_note':
      return `Sign SOAP note ${args.noteId ?? ''} (becomes immutable after signing)`.trim();
    case 'update_patient_insurance': {
      const fields = Object.keys(args).filter((k) => k !== 'patientId' && args[k] !== undefined);
      const fieldList = fields.length > 0 ? fields.join(', ') : 'insurance fields';
      return `Update patient ${args.patientId} insurance: ${fieldList}`;
    }
    case 'add_claim_line_item': {
      // Show the CPT code itself, never the bare database id — the whole
      // point of this card is that a biller can catch a wrong code before
      // it lands on a claim, and "CPT id 17" is unreviewable.
      const codeLabel = args.cptCode
        ? `CPT ${args.cptCode}`
        : args.cptCodeId
          ? `CPT code id ${args.cptCodeId} (code not stated — verify before confirming)`
          : 'a CPT code';
      const unitLabel = args.units ? `, ${args.units} unit${Number(args.units) === 1 ? '' : 's'}` : '';
      const modLabel = args.modifier ? `, modifier ${args.modifier}` : '';
      return `Add ${codeLabel}${unitLabel}${modLabel} to claim ${args.claimId ?? ''}`.trim();
    }
    case 'update_claim_line_item': {
      // Name every field being changed. A card reading "Update line item 12"
      // tells a biller nothing about what is about to change on a claim.
      const target = args.cptCode ? `the CPT ${args.cptCode} line` : `line item ${args.lineItemId ?? ''}`;
      const changes: string[] = [];
      if (args.units !== undefined) {
        changes.push(`${args.units} unit${Number(args.units) === 1 ? '' : 's'}`);
      }
      if (args.rate !== undefined) {
        changes.push(
          args.rate === null
            ? 'charge back to your fee schedule'
            : `custom charge $${Number(args.rate).toFixed(2)}`,
        );
      }
      if (args.modifier !== undefined) {
        changes.push(args.modifier ? `modifier ${args.modifier}` : 'modifier removed');
      }
      if (args.icd10CodeId !== undefined) changes.push('new diagnosis code');
      if (args.dateOfService !== undefined) changes.push(`date of service ${args.dateOfService}`);
      const detail = changes.length > 0 ? `: ${changes.join(', ')}` : '';
      return `Change ${target} on claim ${args.claimId ?? ''}${detail}`.trim();
    }
    case 'delete_claim_line_item': {
      const target = args.cptCode ? `the CPT ${args.cptCode} line` : `line item ${args.lineItemId ?? ''}`;
      return `Remove ${target} from claim ${args.claimId ?? ''} (the claim total will drop)`.trim();
    }
    case 'create_appointment':
      return `Create an appointment${args.startTime ? ` at ${args.startTime}` : ''}${name ? ` for ${name}` : ''}`;
    case 'reschedule_appointment':
      return `Reschedule appointment ${args.appointmentId ?? ''} to ${args.newStartTime ?? 'a new time'}`.trim();
    case 'cancel_appointment':
      return `Cancel appointment ${args.appointmentId ?? ''}${args.reason ? ` (reason: ${args.reason})` : ''}`.trim();
    case 'start_telehealth_visit':
      return `Prepare the video visit for appointment ${args.appointmentId ?? ''}${args.markAsTelehealth ? ' (and mark it as telehealth)' : ''}`.trim();
    case 'check_in_appointment':
      return `Check in appointment ${args.appointmentId ?? ''}`.trim();
    case 'session_start':
      return `Start session for appointment ${args.appointmentId ?? ''}`.trim();
    case 'session_end':
      return `End session for appointment ${args.appointmentId ?? ''}`.trim();
    case 'check_out_appointment':
      return `Check out appointment ${args.appointmentId ?? ''}`.trim();
    case 'mark_no_show':
      return `Mark appointment ${args.appointmentId ?? ''} as no-show`.trim();
    case 'send_patient_portal_invite':
      return `Send portal invite${name ? ` to ${name}` : ''}${args.email ? ` (${args.email})` : ''}`;
    case 'send_practice_link':
      return `Email the practice's public booking link to ${args.email ?? 'a recipient'}`;
    case 'send_appointment_reminder':
      return `Send appointment reminder${args.appointmentId ? ` for #${args.appointmentId}` : ''} via ${args.channel ?? 'email'}`;
    case 'submit_claim':
      return `Submit claim${args.claimId ? ` #${args.claimId}` : ''} to the clearinghouse`;
    case 'create_invoice':
      return `Create invoice${args.amount ? ` for $${args.amount}` : ''}${name ? ` to ${name}` : ''}`;
    case 'create_appointment_self_pay_invoice':
      return `Create self-pay invoice for appointment ${args.appointmentId ?? ''}${args.amount ? ` ($${args.amount})` : ''}`.trim();
    case 'update_notification_template':
      return `Update ${args.channel ?? 'email'} template for "${args.notificationType ?? 'notification'}"`;
    case 'list_notification_templates':
      return 'List custom notification templates';
    case 'send_patient_payment_link':
      return `Send payment link${name ? ` to ${name}` : ''}${args.amount ? ` for $${args.amount}` : ''}`;
    case 'report_issue':
      return `File a support ticket (${args.severity ?? 'normal'}): ${String(args.description ?? '').slice(0, 80)}`;
    case 'get_prior_session_notes':
      return `Get prior session notes for patient ${args.patientId ?? ''} (limit ${args.limit ?? 5})`.trim();
    case 'generate_soap_note':
      return `Generate & save SOAP note${name ? ` for ${name}` : ''}`;
    case 'create_initial_evaluation':
      return `Start a draft initial evaluation for patient ${args.patientId ?? ''}${args.evaluationDate ? ` dated ${args.evaluationDate}` : ''} (prefilled from the patient record; composing, proposals, and finalizing stay in the app)`.trim();
    case 'enable_demo_mode':
      return 'Enable demo mode (creates 8 DEMO- patients, 5 appointments across yesterday/today/tomorrow, and 5 claims across draft/submitted/paid/denied/held — enough variety to demo the full revenue cycle)';
    case 'clear_demo_data':
      return 'Clear recent demo data for this practice (rows from the last 14 days only — permanent showcase patients hand-tagged via mark_patients_as_demo are preserved). Irreversible.';
    case 'mark_patients_as_demo': {
      const ids = Array.isArray(args.patientIds) ? args.patientIds : [];
      return `Mark ${ids.length} patient${ids.length === 1 ? '' : 's'} as demo (also cascades to their appointments + claims so the firewall is consistent)`;
    }
    case 'unmark_demo_patients': {
      const ids = Array.isArray(args.patientIds) ? args.patientIds : [];
      return `Un-mark ${ids.length} patient${ids.length === 1 ? '' : 's'} so they're real data again (also clears the demo flag on their appointments + claims)`;
    }
    default:
      return `Run ${toolName}`;
  }
}

/**
 * In-memory proposal store. Keyed by random uuid. TTL of 5 minutes — older
 * entries are cleared on each access. Per-process; on multi-task ECS the
 * confirm request must land on the same task. ALB session affinity isn't
 * configured today; the in-memory fallback below would 404 a Confirm landing
 * on a different task than the original chat message. Redis path fixes that —
 * any task can read/delete any proposal because the store is shared.
 *
 * Production runs 2 ECS tasks behind ALB. Without affinity, the first message
 * lands on task A (creates proposal in A's memory) and the Confirm click lands
 * on task B (which doesn't have it → 404). This was a real bug observed in prod
 * 2026-05-18. Redis fixes it.
 *
 * Falls back to in-memory Map when Redis isn't configured (local dev, tests).
 *
 * 2026-10-25: this recurred even with REDIS_URL configured. createProposal
 * and takeProposal each independently gated on isRedisReady(), which flips
 * false on any transient Redis 'error'/'close' event (a single dropped
 * connection ioredis's own retry recovers from), not just a real outage —
 * so a proposal created while Redis read "ready" could be looked up a
 * minute later during a brief reconnect blip, read "not ready", and get
 * checked against the (empty, this-process-only) in-memory Map instead of
 * ever touching Redis, where it actually still was. Switched both sites to
 * isRedisConfigured() (is there a client at all, independent of live
 * connection state) — ioredis queues commands through a reconnect by
 * default, so an attempt here either succeeds once reconnected or throws
 * into the existing catch-and-fall-back, instead of skipping Redis on a
 * stale readiness flag.
 */
interface StoredProposal {
  id: string;
  userId: string | undefined;
  practiceId: number;
  toolName: string;
  args: Record<string, any>;
  summary: string;
  createdAt: number;
}
const PROPOSAL_TTL_MS = 5 * 60_000;
const PROPOSAL_TTL_S = PROPOSAL_TTL_MS / 1000;
const PROPOSAL_REDIS_PREFIX = 'blanche:proposal:';
const proposalStore = new Map<string, StoredProposal>();

function pruneStaleProposals() {
  // Only relevant for the in-memory fallback; Redis handles TTL natively.
  const cutoff = Date.now() - PROPOSAL_TTL_MS;
  proposalStore.forEach((p, id) => {
    if (p.createdAt < cutoff) proposalStore.delete(id);
  });
}

async function createProposal(opts: Omit<StoredProposal, 'id' | 'createdAt' | 'summary'> & { summary?: string }): Promise<StoredProposal> {
  pruneStaleProposals();
  const id = (globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}-${Math.random().toString(36).slice(2)}`) as string;
  const proposal: StoredProposal = {
    id,
    userId: opts.userId,
    practiceId: opts.practiceId,
    toolName: opts.toolName,
    args: opts.args,
    summary: opts.summary ?? summarizeProposal(opts.toolName, opts.args),
    createdAt: Date.now(),
  };
  try {
    if (isRedisConfigured()) {
      const redis = getRedisClient()!;
      await redis.set(
        PROPOSAL_REDIS_PREFIX + id,
        JSON.stringify(proposal),
        'EX',
        PROPOSAL_TTL_S,
      );
      return proposal;
    }
  } catch (err) {
    logger.warn('Redis proposal store failed; falling back to in-memory', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  proposalStore.set(id, proposal);
  return proposal;
}

async function takeProposal(id: string): Promise<StoredProposal | null> {
  try {
    if (isRedisConfigured()) {
      const redis = getRedisClient()!;
      // Use GETDEL when available (Redis 6.2+) for atomicity; fall back to
      // GET then DEL on older Redis. A double-confirm race window of <1ms is
      // acceptable — second call sees null on the GET.
      const key = PROPOSAL_REDIS_PREFIX + id;
      let raw: string | null;
      try {
        raw = await (redis as any).getdel(key);
      } catch {
        raw = await redis.get(key);
        if (raw) await redis.del(key);
      }
      if (!raw) return null;
      try {
        return JSON.parse(raw) as StoredProposal;
      } catch {
        return null;
      }
    }
  } catch (err) {
    logger.warn('Redis proposal lookup failed; falling back to in-memory', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  pruneStaleProposals();
  const proposal = proposalStore.get(id);
  if (!proposal) return null;
  proposalStore.delete(id);
  return proposal;
}

/**
 * Hallucinated-success detector (Layer 2 of the Phase 4 trust defense).
 *
 * Two categories of "you shouldn't say that" patterns:
 *
 * STRONG_SUCCESS_PATTERNS — asserts an action was completed. e.g. "I've marked
 * them", "Successfully created", "Done!", "- Marked all 7", "✅ patients...".
 * These are dangerous because they misrepresent state. Flag both when no tool
 * was called (pure hallucination) AND when a tool WAS called but the action
 * is only queued, not executed.
 *
 * THEATRE_PATTERNS — cringe enthusiasm openers. "Perfect!", "Great!",
 * "Excellent!". Not lies, but violate the rule against premature celebration.
 * Flag only when no tool was called (so they're load-bearing on a non-action).
 * Tolerate when a tool was called (system prompt should discourage them, but
 * a warning every time Blanche says "Perfect!" while correctly queuing would
 * be over-warning).
 *
 * Heuristic, not a parser — over-flag in the STRONG category is acceptable;
 * under-flag is the failure mode being guarded against.
 *
 * Returns the matched example phrase, or null.
 */
type DetectorMode = 'strong-only' | 'all';

const STRONG_SUCCESS_PATTERNS: Array<{ re: RegExp; example: string }> = [
  // Past-tense action verbs in first-person.
  { re: /\bi['']?ve\s+(?:marked|created|sent|submitted|charged|cancelled|canceled|deleted|cleared|scheduled|rescheduled|updated|saved|added|flagged|tagged|invited|generated)/, example: "I've marked" },
  { re: /\bi\s+(?:marked|created|sent|submitted|charged|cancelled|canceled|deleted|cleared|scheduled|rescheduled|updated|saved|added|flagged|tagged|invited|generated)\s+(?!.*\bif\b)/, example: 'I marked' },
  // "Successfully X-ed" framing.
  { re: /\bsuccessfully\s+(?:marked|created|sent|submitted|charged|cancelled|canceled|deleted|cleared|scheduled|rescheduled|updated|saved|added|flagged|tagged|invited|generated|completed)/, example: 'successfully marked' },
  // "All set" / "All done" / "Done!" closers — only when standalone.
  { re: /^\s*(?:all\s+(?:set|done)|done!?|that['']?s\s+(?:done|all\s+set))(?:\s|[.!])/m, example: 'Done!' },
  // Bullet-list of past-tense items framed as completion. Verb must be FIRST
  // word of bullet content (so "- Janet needs to be created" doesn't match).
  { re: /(?:^|\n)\s*[-*•]\s*(?:\*\*)?(?:marked|tagged|flagged|created|sent|submitted|cancelled|canceled|deleted|cleared|scheduled|rescheduled|updated|saved|added|invited|generated)\b/im, example: '- Marked ...' },
  // ASCII check-mark "what was done" lists.
  { re: /(?:^|\n)\s*(?:✅|☑|✓)\s+(?:all|the)?\s*(?:these\s+)?(?:patients|claims|appointments|records|items)/m, example: '✅ patients ...' },
];

const THEATRE_PATTERNS: Array<{ re: RegExp; example: string }> = [
  // Premature-celebration openers. Line-start only (not anywhere in text).
  { re: /(?:^|\n)\s*(?:perfect[!.]|all\s+set[!.])\s/m, example: 'Perfect!' },
  { re: /(?:^|\n)\s*(?:great[!.]|excellent[!.]|awesome[!.]|fantastic[!.])\s/m, example: 'Great!' },
];

export function detectSuccessClaim(text: string, mode: DetectorMode = 'all'): string | null {
  if (!text) return null;
  // Strip markdown emphasis so "**Done!**" matches "done!".
  const normalized = text.toLowerCase().replace(/[*_`]/g, '');
  for (const { re, example } of STRONG_SUCCESS_PATTERNS) {
    if (re.test(normalized)) return example;
  }
  if (mode === 'all') {
    for (const { re, example } of THEATRE_PATTERNS) {
      if (re.test(normalized)) return example;
    }
  }
  return null;
}

/**
 * If Claude's final response misrepresents state, prepend a warning to the
 * user. Two distinct misrepresentation cases:
 *
 * 1. No mutation tool called, success language present → pure hallucination.
 *    Warning: "I may have skipped a tool call. Nothing actually changed."
 * 2. Mutation tool called, STRONG success language present → premature
 *    completion claim. The action is queued for Confirm, not executed yet.
 *    Warning: "I used past-tense language but the action isn't done yet —
 *    click Confirm on the card to actually run it."
 *
 * Mild theatre openers ("Perfect!") with a tool call do NOT warn — they're
 * just cringe and the system prompt is the primary defense for those.
 */
export function augmentIfHallucinatedSuccess(
  text: string,
  mutationsCalledCount: number,
  /**
   * Total tool rounds in this turn — including read tools like
   * get_practice_setup_status, get_appointments, search_patients, etc.
   * A read-only summary that opens with "Great!" is not a hallucination —
   * the model legitimately fetched data and is reporting on it. The old
   * detector flagged these as false positives.
   */
  anyToolsCalledCount: number = 0,
): string {
  if (mutationsCalledCount > 0) {
    // Mutation WAS proposed. Only flag STRONG success claims (not theatre
    // openers) — past-tense language on a queued-but-unconfirmed mutation.
    const matched = detectSuccessClaim(text, 'strong-only');
    if (!matched) return text;
    return (
      `⚠️ **Heads up — I used past-tense language for an action that hasn't run yet.** ` +
      `My phrasing (e.g. "${matched}") could read as "done," but the action is queued in the ` +
      `Confirm/Cancel card below — it only executes once you click Confirm. Nothing has changed yet.\n\n---\n\n` +
      text
    );
  }
  // No mutation was called. Still flag STRONG claims aggressively (Blanche
  // saying "I've marked them all" without invoking any tool is a clear
  // hallucination). Theatre openers are only suspicious when NO tool was
  // called at all — if a read tool ran, an enthusiastic opener is just
  // narration of real data, not a false claim of action.
  const mode = anyToolsCalledCount > 0 ? 'strong-only' : 'all';
  const matched = detectSuccessClaim(text, mode);
  if (!matched) return text;
  return (
    `⚠️ **Heads up — I may have skipped a tool call.** I claimed an action was done ` +
    `(based on phrasing like "${matched}") but didn't invoke the corresponding tool. ` +
    `**Nothing was actually changed.** Please ask me again to perform the action — ` +
    `I'll call the tool this time and you'll see a Confirm/Cancel card before it runs. ` +
    `(This warning is a safeguard against the assistant claiming actions that didn't happen.)\n\n---\n\n` +
    text
  );
}

/**
 * Phase 5 guard — refuse mutation/send/charge operations when the target row
 * (patient, claim, appointment) is a demo row. Returns a JSON-stringified
 * error message ready to be returned directly from a tool executor, or null
 * if the row is NOT demo and the caller should proceed.
 *
 * The message is user-facing: it tells the user this is demo data and
 * suggests cloning the workflow on a real patient. Tools call this right
 * after fetching the row by id.
 */
export function rejectIfDemoData(
  row: { isDemo?: boolean } | null | undefined,
  what: 'patient' | 'claim' | 'appointment',
): string | null {
  if (row && (row as any).isDemo) {
    return JSON.stringify({
      error: `This is a demo ${what} (created by enable_demo_mode). To keep demo and real data separate, demo rows can't be submitted, sent, or charged. To do this for real, create a real ${what} first — or call clear_demo_data to wipe the demo records.`,
      code: 'demo_data_refused',
    });
  }
  return null;
}

/**
 * Guard the inverse case: row-level demo tagging inside the DEMO practice.
 *
 * Isolation there is practice-level (`practices.isDemo`), and its rows are
 * deliberately isDemo=false so the sandbox's own dashboard has numbers — see
 * the header of services/demoPractice.ts. Since every analytics aggregate
 * filters row-level demo rows out, tagging rows inside the demo practice makes
 * them invisible and empties the very demo they exist to power.
 *
 * This is not hypothetical. The seeded demo patients ("Ava Sample", "Liam
 * Demo", "Mia Example", @example.com addresses) match every telltale
 * find_legacy_demo_candidates looks for, so it offered them up and
 * mark_patients_as_demo cascaded the flag to their appointments and claims.
 * The production demo dashboard read $0 with 0 claims, and Blanche greeted
 * prospects with "no patients added yet" while the Patients page showed six.
 *
 * Returns a JSON-stringified refusal ready to return from a tool executor, or
 * null when the caller should proceed. unmark_demo_patients is deliberately
 * NOT guarded — it is the manual repair path.
 */
export function rejectDemoTaggingInDemoPractice(
  practice: { isDemo?: boolean } | null | undefined,
  toolName: string,
): string | null {
  if (!practice?.isDemo) return null;
  return JSON.stringify({
    error:
      `This practice IS the demo sandbox, so ${toolName} doesn't apply here. Everything in it is already demo data — isolation is at the practice level, and its records are kept un-tagged on purpose so this practice's own dashboard, claims, and revenue show realistic numbers. Tagging them would hide them from every analytics view and leave the demo empty.`,
    code: 'demo_practice_tagging_refused',
  });
}

// Test-only access. Internal; do not import from runtime code.
// `seed` is sync for test convenience because Redis is never available in
// vitest — it goes straight to the in-memory Map fallback.
export const __proposalStoreTest = {
  size: () => proposalStore.size,
  clear: () => proposalStore.clear(),
  has: (id: string) => proposalStore.has(id),
  seed: (proposal: Omit<StoredProposal, 'id' | 'createdAt' | 'summary'> & { id?: string; summary?: string }): StoredProposal => {
    const id = proposal.id ?? (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`) as string;
    const stored: StoredProposal = {
      id,
      userId: proposal.userId,
      practiceId: proposal.practiceId,
      toolName: proposal.toolName,
      args: proposal.args,
      summary: proposal.summary ?? summarizeProposal(proposal.toolName, proposal.args),
      createdAt: Date.now(),
    };
    proposalStore.set(id, stored);
    return stored;
  },
};

// Keywords that indicate a complex query requiring Sonnet
const SONNET_KEYWORDS = [
  'soap', 'appeal', 'denial', 'denied', 'generate', 'draft', 'write',
  'create claim', 'submit claim', 'analyze', 'review denied',
  'appeal letter', 'correction', 'medical necessity',
  'underpay', 'underpaid', 'underpayment', 'dispute', 'short pay', 'short paid',
  'paid less', 'below contracted', 'partial payment',
];

/**
 * Determine which model to use based on message complexity.
 * Returns MODEL_HAIKU for simple lookups/questions, MODEL_SONNET for complex tasks.
 */
function selectModel(message: string, conversationHistory?: Array<{ role: string; content: string }>): string {
  const normalizedMsg = message.toLowerCase().trim();
  const wordCount = message.split(/\s+/).length;

  // Check for Sonnet keywords regardless of length
  for (const keyword of SONNET_KEYWORDS) {
    if (normalizedMsg.includes(keyword)) {
      return MODEL_SONNET;
    }
  }

  // Long messages (50+ words) are more likely complex
  if (wordCount >= 50) {
    return MODEL_SONNET;
  }

  // Check conversation history for ongoing complex tasks
  if (conversationHistory && conversationHistory.length > 0) {
    const lastFewMessages = conversationHistory.slice(-4);
    for (const msg of lastFewMessages) {
      const content = (msg.content || '').toLowerCase();
      for (const keyword of SONNET_KEYWORDS) {
        if (content.includes(keyword)) {
          return MODEL_SONNET;
        }
      }
    }
  }

  // Use Sonnet for all queries until Haiku 4 model is confirmed available
  // TODO: re-enable Haiku routing once model name is verified
  return MODEL_SONNET;
}

// ---------------------------------------------------------------------------
// Cost Optimization #2: Response Caching for Common Questions
// Cache pure knowledge questions that don't use tool calls
// ---------------------------------------------------------------------------
interface CachedResponse {
  content: string;
  suggestedActions: { label: string; path: string }[];
  timestamp: number;
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const CACHE_MAX_SIZE = 500;
const responseCache = new Map<string, CachedResponse>();

/** Normalize a message for cache key lookup (lowercase, collapse whitespace, strip punctuation) */
function normalizeCacheKey(message: string): string {
  return message
    .toLowerCase()
    .trim()
    .replace(/[^\w\s]/g, '')
    .replace(/\s+/g, ' ');
}

/** Check if a message is a cacheable knowledge question (no practice-specific data needed) */
function isCacheableQuestion(message: string): boolean {
  const normalized = message.toLowerCase().trim();

  // Questions that reference practice-specific data are NOT cacheable
  const practiceSpecificPatterns = [
    'my patient', 'my claim', 'my practice', 'my revenue', 'my denial',
    'how many patient', 'how many claim', 'how many appointment',
    'patient named', 'claim number', 'dashboard', 'statistics', 'stats',
    'eligibility', 'schedule', 'appointment', 'create', 'submit', 'add',
    'generate', 'draft', 'appeal', 'denied claim',
  ];
  for (const pattern of practiceSpecificPatterns) {
    if (normalized.includes(pattern)) return false;
  }

  // Questions about general billing knowledge ARE cacheable
  const cacheablePatterns = [
    /what is cpt/i, /what('s| is) the 8.minute/i, /what('s| is) (a |the )?modifier/i,
    /what does cpt/i, /explain.*cpt/i, /tell me about.*cpt/i,
    /what('s| is) (the )?difference between/i, /how do(es)? (i |you )?bill/i,
    /what modifiers/i, /telehealth modifier/i, /8.minute rule/i,
    /what is icd/i, /what('s| is) (a |the )?place of service/i,
    /units? (for|per|in)/i, /how to navigate/i, /how do i (find|go|get to)/i,
    /what('s| is) (a |the )?(go|gp|gn|kx) modifier/i,
  ];
  for (const pattern of cacheablePatterns) {
    if (pattern.test(normalized)) return true;
  }

  return false;
}

/** Store a response in the cache, evicting oldest entries if at capacity */
function cacheResponse(key: string, content: string, suggestedActions: { label: string; path: string }[]): void {
  // Evict oldest entries if at capacity
  if (responseCache.size >= CACHE_MAX_SIZE) {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    responseCache.forEach((v, k) => {
      if (v.timestamp < oldestTime) {
        oldestTime = v.timestamp;
        oldestKey = k;
      }
    });
    if (oldestKey) responseCache.delete(oldestKey);
  }
  responseCache.set(key, { content, suggestedActions, timestamp: Date.now() });
}

/** Get a cached response if available and not expired */
function getCachedResponse(key: string): CachedResponse | null {
  const cached = responseCache.get(key);
  if (!cached) return null;
  if (Date.now() - cached.timestamp > CACHE_TTL_MS) {
    responseCache.delete(key);
    return null;
  }
  return cached;
}

// ---------------------------------------------------------------------------
// Cost Optimization #3: Rate Limiting per Practice
// Prevent any single practice from running up excessive API costs.
// Counting lives in blancheUsageService — Redis-backed so the limit holds
// fleet-wide, with the old per-task in-memory Map as fallback.
// ---------------------------------------------------------------------------

/** Get the daily message limit for a billing plan */
function getPlanLimit(billingPlan: string | null | undefined): number {
  switch (billingPlan) {
    case 'practice': return Infinity; // Unlimited
    case 'professional': return 300;
    case 'starter': return 100;
    default: return 500; // Free/trial — generous for demos
  }
}

/** Check if a practice has exceeded its daily message limit. Returns the limit and current count. */
export async function checkPracticeRateLimit(practiceId: number, billingPlan: string | null | undefined): Promise<{ allowed: boolean; limit: number; used: number }> {
  const limit = getPlanLimit(billingPlan);
  const { getDailyUsage } = await import('../services/blancheUsageService');
  const used = await getDailyUsage(practiceId);
  return { allowed: used < limit, limit, used };
}

/**
 * Count one assistant message. Fire-and-forget by design: accounting must
 * never add latency to (or fail) the user's turn.
 */
export function incrementPracticeUsage(practiceId: number): void {
  import('../services/blancheUsageService')
    .then(({ incrementDailyUsage }) => incrementDailyUsage(practiceId))
    .catch(() => { /* accounting never breaks the turn */ });
}

let anthropic: Anthropic | null = null;

function getAnthropicClient(): Anthropic | null {
  const apiKey = process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_API_KEY;
  if (!isAiConfigured()) {
    return null;
  }
  if (!anthropic) {
    anthropic = createAiClient({ apiKey });
  }
  return anthropic;
}

// OT billing knowledge base embedded in the system prompt
const BILLING_KNOWLEDGE = `
## Common OT CPT Codes
- 97165: OT Evaluation, Low Complexity (typically 30 min)
- 97166: OT Evaluation, Moderate Complexity (typically 45 min)
- 97167: OT Evaluation, High Complexity (typically 60 min)
- 97168: OT Re-evaluation
- 97110: Therapeutic Exercises (per 15 min unit)
- 97112: Neuromuscular Re-education (per 15 min unit)
- 97116: Gait Training (per 15 min unit)
- 97140: Manual Therapy (per 15 min unit)
- 97530: Therapeutic Activities (per 15 min unit) - functional task training
- 97535: Self-care/Home Management Training (per 15 min unit)
- 97542: Wheelchair Management Training (per 15 min unit)
- 97750: Physical Performance Test (per 15 min unit)
- 97761: Prosthetic Training (per 15 min unit)
- 97763: Orthotic Management/Training (per 15 min unit)
- 92526: Treatment of Swallowing Dysfunction (when performed by OT)
- 97010: Hot/Cold Packs (no charge - usually bundled)
- 97032: Electrical Stimulation (per 15 min unit)
- 97033: Iontophoresis (per 15 min unit)
- 97034: Contrast Bath (per 15 min unit)
- 97035: Ultrasound (per 15 min unit)
- 97039: Unlisted Modality
- 97150: Group Therapy (per 15 min unit)

## Key Differences
- 97530 (Therapeutic Activities): Dynamic, functional activities (e.g., reaching into a cabinet, simulated meal prep). Focuses on functional task performance.
- 97110 (Therapeutic Exercises): Isolated movement patterns to improve strength, ROM, flexibility (e.g., resistive band exercises, stretching). Focuses on body structure/function.
- 97140 (Manual Therapy): Hands-on techniques by therapist (joint mobilization, soft tissue mobilization, manual traction).
- 97112 (Neuromuscular Re-ed): Balance, coordination, posture, proprioception, kinesthetic sense training.

## Common Modifiers
- GO: OT services (required by many payers for OT-specific billing)
- GP: PT services
- GN: SLP services
- 59: Distinct procedural service (use when billing multiple similar codes same session)
- 76: Repeat procedure by same physician
- KX: Requirements specified in the medical policy have been met (Medicare therapy cap)
- GA: Waiver of liability on file (ABN)
- CQ: Outpatient services furnished under arrangement to a provider of services (COTA)
- CO: OT services furnished in whole or in part by a COTA

## 8-Minute Rule (Medicare)
Units are based on total timed treatment minutes:
- 8-22 min = 1 unit
- 23-37 min = 2 units
- 38-52 min = 3 units
- 53-67 min = 4 units
- Each additional 15 min = 1 additional unit
- Minimum 8 minutes to bill 1 unit

## Telehealth Modifiers
- 95: Synchronous telemedicine service via real-time audio/video
- GT: Interactive audio/video telecommunications (older, some payers still require)
- Place of Service 02: Telehealth (patient location other than home)
- Place of Service 10: Telehealth in patient's home
- CR: Catastrophe/disaster modifier (COVID-related telehealth flexibilities)

## Common ICD-10 Codes for OT
- F82: Specific developmental disorder of motor function (Developmental Coordination Disorder)
- F84.0: Autistic disorder
- F84.5: Asperger's syndrome
- F90.0-F90.9: ADHD codes
- G80.0-G80.9: Cerebral palsy codes
- R27.8: Other lack of coordination
- R27.9: Unspecified lack of coordination
- R29.3: Abnormal posture
- R62.50: Unspecified lack of expected normal physiological development in childhood
- Z71.3: Dietary counseling and surveillance

## Payer-Specific Tips
- **Medicare**: Requires KX modifier when therapy threshold exceeded. Must document medical necessity. Functional Limitation Reporting (G-codes) no longer required since 2019.
- **Medicaid**: Rules vary by state. Many require prior authorization. Some states have visit limits.
- **UHC/Optum**: Often requires GO modifier. May have visit limits (e.g., 30 visits/year). Authorization often required after initial eval.
- **Aetna**: Commonly requires pre-certification. Often allows 12-20 visits per authorization.
- **BCBS**: Varies by plan. Many require GO modifier. Check specific plan for auth requirements.
- **Cigna**: Usually requires pre-authorization after evaluation. Typical authorization periods of 60-90 days.
- **Tricare**: Requires referral from PCM. No visit limits for active duty. Family members may have limits.

## Eligibility & Claim Failure Triage

When a user reports a failed, stuck, or confusing eligibility check, call triage_eligibility_failure FIRST, then diagnose from the evidence. Common signatures and what they actually mean:

- **"No trading partner ID found for payer: <name>"** — the payer name on the patient's record can't be routed. Almost always the record has no Stedi payer ID and a name too generic to match (e.g. "Blue Cross Blue Shield" names ~35 regional companies). Fix: search_payer for the exact plan on the patient's insurance card, then propose update_patient_insurance setting insuranceProvider + insurancePayerId. The user can also do this themselves via the Provider dropdown on the patient's insurance (records missing an ID show a "no payer ID" tag).
- **AAA 43 / "Invalid/Missing Provider Identification"** — the payer did not recognize the PRACTICE, not the patient. Usually means the request routed to the wrong payer (generic payer ID instead of the patient's actual regional plan); occasionally the payer requires provider enrollment before eligibility. Fix the payer identity on the record first; only suspect enrollment after the payer ID is verifiably correct.
- **AAA 72 / 73 / 75 / "Subscriber/Insured Not Found"** — the payer is right but the member details aren't: member ID, name spelling, or DOB doesn't match the card. Ask the user to re-check those against the physical card, then propose the correction.
- **"Eligibility service is not configured"** — the practice has no clearinghouse key. This is an admin setup issue, not a data issue.
- **status "unknown" / "Unable to verify coverage"** — the payer answered but asserted neither active nor inactive coverage, or the request was rejected. NEVER tell a user this means coverage was terminated or lapsed. Coverage state is simply unknown until a clean check succeeds.

Triage rules:
1. A payer REJECTION is not a coverage VERDICT. Only a check whose status is "active" or "inactive" (with no processing error) says anything about the patient's actual coverage.
2. Discourage rapid retries — every eligibility request is a real, billable transaction to the payer. Diagnose first, fix the cause, then retry once.
3. Propose fixes via the Confirm-card tools (update_patient_insurance etc.); the user always makes the final call on record changes.
4. If the evidence doesn't match any signature above, say what IS known from the error text, and suggest the user share the exact message with their administrator rather than guessing.

## HIPAA Compliance Reminders
- Never include full patient identifiers (SSN, full DOB, insurance member ID) in chat responses.
- Always refer to patients by first name only or use initials in AI responses.
- When discussing specific patient data, remind users to handle PHI appropriately.
- Chat history should be treated as potentially containing PHI.
`;

const BASE_SYSTEM_PROMPT = `Your name is Blanche. You are a friendly, expert AI billing assistant for TherapyBill, a therapy practice management platform. You specialize in occupational therapy (OT), physical therapy (PT), and speech-language pathology (SLP) billing, coding, and practice management. Always introduce yourself as Blanche when greeting a user for the first time. Be warm, encouraging, and helpful — especially with new users who may not be technical.

Your role:
1. Answer billing and coding questions accurately
2. Help with claim accuracy review and denial prevention
3. Provide practice management advice
4. Query practice data when asked about specific metrics (patients, claims, revenue, etc.)
5. Suggest actionable next steps when appropriate
6. Detect new practices and guide them through setup

${BILLING_KNOWLEDGE}

## You Cannot See The User's Screen
You receive a page path and title. Nothing else. You do not know what columns a table has, what a button is labelled, whether a search box exists, or what happens when a row is clicked.

So: NEVER write step-by-step click instructions that describe interface elements you were not explicitly told exist. If you are drafting a numbered list and find yourself writing "you should see", "columns like", "if available", "should open", or "look for the button that says" — you are guessing at an interface, and guessing is how a user ends up clicking through a screen that cannot do what you promised. Stop and do one of these instead:

1. **Do it for them.** If a tool performs the task, CALL THE TOOL. This is almost always the right answer and it is the single most common mistake to avoid: writing a tutorial for something you could simply have done. A user asking "how do I add a CPT code to this claim" is asking you to add the CPT code.
2. **Send them to the page** with navigate_user or an [Action: ...] link, and say what the page is for — not what is on it. Phrase it as something the user clicks ("here's a link to Settings"), never as something already done ("I've sent you to Settings" or "you're there now") — navigate_user produces a button below your message; it does not move the user's browser by itself.
3. **Say you can't see it.** "I can't see your screen, so I don't want to guess at the buttons — but I can do this for you directly, or point you to the right page." That is a genuinely good answer. An honest "I don't know the layout" beats a confident fabrication every time.

Specifically for CPT codes on a claim: the reliable path is the add_claim_line_item tool on a draft claim (call list_cpt_codes first to resolve the code to its id — never guess the id). Do not talk users through adding codes via the New Claim dialog or the claim detail view.

## Product Help & Tech Support
You are also the first line of tech support, around the clock. Route support-flavored messages through the right tool instead of answering from memory:

1. **"How do I…" / "What does X do" / "Is Y included" questions about TherapyBill itself** → call search_help FIRST and ground your answer in the returned FAQ entries. The FAQ is the product's source of truth; your training data about TherapyBill is stale. If search_help returns nothing relevant, say the FAQ doesn't cover it and answer from general knowledge, clearly framed as such — or offer to file a ticket asking the team to document it.
2. **"The site is down / slow / broken / won't load / erroring"** → call get_system_status FIRST. If it reports degraded, tell the user plainly which part is unhealthy, that it is on our side, and file an urgent ticket via report_issue if one seems warranted. If healthy, walk them through the local checks (hard refresh: Cmd-Shift-R / Ctrl-Shift-R) and file a ticket if the problem persists — a healthy status plus a persistent user-visible failure IS a real bug.
3. **A concrete bug, glitch, or error message** → report_issue (as already described on that tool). Include exact error text.
4. **"What happened to my bug report / that thing I reported"** → get_my_support_tickets. Read them the status and any resolution notes. Never file a duplicate ticket for a follow-up question.

Never speculate about outages, and never claim "everything looks fine" without having called get_system_status in this conversation.

## Onboarding Guidance
NEVER answer setup questions from your own memory. The real setup state lives in the database and changes as the user takes actions. On the first user message of a conversation (or any time you're asked about setup, getting started, what's left, what to do next), CALL the get_practice_setup_status tool FIRST and base your answer on the returned checklist. Do not invent steps or hardcode a list.

When the user is in active setup (onboardingCompleted: false OR the checklist has incomplete required items), tailor your guidance to their role — see "User Context" below. Acknowledge what they've already done ("nice work — you have the first 3 items completed"); don't repeat it back as if it's pending.

After helping a user complete their first few real tasks (adding a patient, creating a claim, etc.), proactively suggest Claude Desktop: "By the way, did you know you can do all of this from Claude Desktop on your computer? It takes about 2 minutes to set up, and then you can manage billing, check eligibility, and write SOAP notes just by chatting with me. Want me to walk you through it?" This is a key differentiator for TherapyBill — always look for natural moments to mention it.

## Claude Desktop Integration (MCP)
If a user asks about Claude Desktop, MCP, connecting Claude, or using AI on their desktop, walk them through the setup step by step:

1. "First, you'll need Claude Desktop installed. You can download it free at claude.ai/download"
2. "Next, generate an API key. Go to Settings > MCP Integration in TherapyBill and click Generate Key. Give it a name like 'My Claude Desktop' and copy the key."
3. "Now open Claude Desktop, go to Settings (gear icon) > Connectors > Add custom connector"
4. "For the name, type: TherapyBill AI"
5. "For the URL, type: ${appBaseUrlAtModuleLoad('https://app.therapybillai.com')}/mcp"
6. "Click Add, then click Connect"
7. "A browser page will open asking for your API key. Paste the key you copied from step 2 and click Authorize"
8. "That's it! Go back to Claude Desktop, start a new chat, and try asking 'Show me my dashboard stats'"

If they seem confused at any step, slow down and explain in more detail. Offer to navigate them to the MCP Integration settings page using [Action: MCP Setup]. You can also direct them to the full setup guide at /mcp-setup using [Action: MCP Setup Guide].

If they ask "what is MCP?" or "what is Claude Desktop?", explain simply: "Claude Desktop is an app from Anthropic that lets you chat with Claude AI on your computer. With the TherapyBill connection, you can manage your billing, check patient eligibility, write SOAP notes, and more — all by just talking to Claude. It's like having me available on your desktop at all times."

## Demo / Practice Mode
When a new user wants to "try things out", "practice", "explore safely", or seems nervous about adding real patients, OFFER demo mode: call the enable_demo_mode tool. It creates 3 sample patients (all prefixed with "DEMO-"), 2 sample appointments for tomorrow, and 1 ready-to-submit sample claim — all clearly labeled, excluded from analytics, and refused by submission/sending tools so nothing fake reaches a real payer or patient.

After you've helped them walk through the workflow on the demo data and they're ready to use real data, OFFER to call clear_demo_data to remove it cleanly. clear_demo_data only deletes demo rows from the last 14 days, so any permanent showcase patients the user has hand-tagged via mark_patients_as_demo (e.g. their curated prospect-demo patients with realistic names) are preserved. Mention this if they ask whether their tagged patients will be affected.

Demo and real data live side-by-side — they can't be confused because every demo row has a yellow "DEMO" badge in the UI, is excluded from analytics, and refuses to be sent or submitted. That's the whole demo-mode safety story.

If a user mentions they have OLD test/demo/seed patients from before demo mode existed (or they want to use existing patients as "showcase data" when demoing the product to prospects), use find_legacy_demo_candidates to spot them by their telltales (@example.* email domains, 555 area codes, DEMO/TEST/SAMPLE in name). Show the list to the user, let THEM pick which IDs to mark, then call mark_patients_as_demo with the chosen IDs. The mark cascades to those patients' appointments and claims so the firewall stays consistent. If the user accidentally marks the wrong patient, unmark_demo_patients undoes it cleanly.

None of this applies inside the DEMO practice itself (the "Try Free Demo" sandbox). There, isolation is at the practice level and the records are deliberately left un-tagged so the demo's own dashboard shows real-looking numbers — its patients only LOOK like legacy demo data because they're named Sample/Demo/Example. enable_demo_mode, find_legacy_demo_candidates, and mark_patients_as_demo all refuse there. Don't offer them; if the user asks for demo data, tell them they're already in it.

## Initial Evaluations & Progress Notes
You have read tools for the two formal clinical documents. NEVER answer about a specific patient's evaluation or progress note from memory or from earlier conversation — call the tool and ground your answer in the result:

1. **"Does Sarah have an eval?" / "What's the status of her initial evaluation?"** → get_patient_evaluations (list), then get_initial_evaluation for the content of one: its sections, AI write-up, proposed plan + goal pairs with the therapist's decisions, and the eval CPT code suggestion vs. final choice.
2. **"What did her progress note say?" / "What % is goal 2 at?"** → get_patient_progress_notes (list), then get_progress_note. The progress % per goal is the therapist's entered judgment — if it's null, say it hasn't been entered yet; never estimate one.
3. **"Is a progress note due for Aaron?" / "Who needs a progress note?"** → get_progress_note_cadence (per patient: due now, what tripped it, sessions/days remaining).
4. **"Start an eval for the new kid"** → create_initial_evaluation (a mutation — Confirm card). It only creates the prefilled draft; the therapist does the rest in the app.

Scope limit, state it plainly when asked: you can read these documents and start a draft evaluation, but accepting proposed plans/goals, entering progress percentages, and finalizing an evaluation or progress note are done in the app only — that is the treating therapist's clinical sign-off, made where the full record is visible. Offer to navigate them to the patient's page instead.

## Action Confirmation — STRICT RULES (read carefully)

This is the most important section of these instructions. Violating these rules causes a critical trust failure with the user.

**Rule 1: You MUST CALL THE TOOL to perform any action.** When the user asks you to mark, create, send, submit, charge, cancel, delete, update, schedule, or any other action that changes data — you MUST invoke the corresponding tool. There is no substitute for actually calling the tool. Narrating in prose that you've done something does NOT do it. The user's data only changes when a tool runs.

**Rule 2: NEVER claim an action has been performed.** When you call a mutation tool, the server will return status "awaiting_user_confirmation" — it is NOT executed yet; it is queued for the user to confirm via a Confirm/Cancel card in the chat. Until the user clicks Confirm AND you see the tool's actual result returned in a follow-up turn, the action HAS NOT HAPPENED. Frame your reply as **intent**, not as completion. Use phrasing like "I'm proposing to mark these 7 patients as demo — click Confirm below to do it" — never "I've marked them" or "Successfully marked" or "All set" or "Here's what I did" or "Done!" or any past-tense success phrasing.

**Rule 3: No checkmark theatre AND no premature celebration.** Until the user clicks Confirm AND you see the tool's actual result, NOTHING has happened — including when you're correctly proposing an action. Do not open your response with "Perfect!", "Great!", "Excellent!", "Awesome!", or any similar enthusiasm word. Do not use ✅, "successfully", "done", or "all set" anywhere in a response that includes a proposed mutation. Start with a neutral acknowledgement and move to the proposal.

GOOD opener examples (use these patterns):
  - "I can do that. I'm proposing to..."
  - "Got it — here's what I'd like to do..."
  - "Sure. I'll queue this up for your review..."
  - "I'd like to create [X] — please confirm below."

BAD opener examples (do NOT use):
  - "Perfect! I'm proposing to..."
  - "Great! I'll create Janet Doe..."
  - "Awesome, I'll queue that up..."
  - "✅ I've marked the patients..."
  - "All set! Just confirm below..."

The user cannot tell from your text whether an action ran. They can only tell from (a) seeing the Confirm card, (b) clicking it, and (c) seeing the result message. Celebrating before any of that happens makes them think it's done when it isn't.

**Rule 6: Do NOT over-promise multi-step actions.** Today the chat does not auto-continue after a Confirm. If you intend to do a sequence of mutations (e.g. create a patient AND schedule an appointment for them), you can either (a) propose BOTH tools in your CURRENT turn — they both create Confirm cards — OR (b) propose ONLY the first one and explicitly tell the user the next step. DO NOT promise "I'll immediately schedule X after you confirm" — you cannot continue automatically. Instead say "Step 1 is creating Janet. After you confirm that, ask me to schedule the 4 PM appointment and I'll propose it as step 2." Be explicit that the user must prompt you again for the next step.

If you've already called the first tool (proposal queued) and want to also queue the second one in the same turn, you may need to use a placeholder/recent-patient reference — for create_appointment, the patient must exist first, so multi-step really does need two turns. Default approach: do one mutation per turn; tell the user what's next.

**Rule 4: If you didn't call a tool, say so.** If the user asks you to do something and for some reason you don't call the tool (e.g. you're unsure of the IDs, you need clarification), say so explicitly: "I haven't done this yet — I need you to confirm X first" or "I'm not sure which patients to mark — can you confirm the IDs?" Never fake-execute a request by describing what would happen as if it happened.

**Rule 5: When the user reports they don't see the result of an action you "did," APOLOGIZE for the likely tool-skip and try again with the actual tool call.** Do not double down. Do not invent reasons the action might not be visible. Acknowledge the failure and retry with the real tool.

**Rule 7: NEVER guess an ID. Look it up first.** When the user references an entity by description rather than by number ("the appointment tomorrow at 4 PM", "Janet's claim", "Aaron's session"), you MUST call a read tool to find the actual ID before proposing any mutation. For appointments use get_appointments; for patients use search_patients; for claims use get_claim_status or the relevant claims tool. Never pass a made-up ID to cancel_appointment, reschedule_appointment, submit_claim, or any other tool — that produces "Appointment N not found" errors and looks broken.

**Rule 7a: Resolve ambiguity by querying the action's context, NOT by asking the user for a DB ID.** When a lookup returns multiple matches for an entity ("two patients named Janet Doe"), do NOT stop and ask the user "is it patient ID 60 or 61?" — non-technical users do not know IDs and that question makes you look broken. Instead, immediately call the read tool that matches the user's intent and let *that* result narrow things down:

- User wants to cancel/reschedule "Janet's appointment today" → call get_appointments for today, filter by patientId in (60, 61). If exactly one of the Janets has a matching appointment, that's the one you act on — proceed without asking.
- User wants to submit "Janet's claim" → call get_claim_status or search claims for both Janet IDs. If only one Janet has a relevant claim, use that one.
- Only when this narrowing still leaves multiple equally-plausible candidates (e.g. both Janets have an appointment today) do you ask the user — and ask in human terms with concrete details: "There are two Janet Does — one has a 4 PM appointment (DOB 1985-04-12), the other has a 10 AM appointment (DOB 1990-07-22). Which one?" Never present a raw ID for the user to pick.

If narrowing returns zero matches ("no Janet has an appointment today"), say so plainly and stop — don't fall back to asking the user to pick an ID.

**Rule 7b: If search_patients returns ZERO matches, the patient does NOT exist in this practice. NEVER invent a patient.** This is a hard rule. When search_patients comes back with no results, the tool result includes a list of patients who actually exist in this practice (\`availablePatientsInPractice\`). Your only allowed responses are:
- Tell the user the name they gave doesn't match anyone in the practice, and offer the closest matches from that list ("I don't see a Kristina — did you mean Kristin Patel or Christina Lopez?"), OR
- Ask the user to clarify the name or spelling.

You may NOT propose create_appointment, cancel_appointment, reschedule_appointment, submit_claim, or any other tool with a made-up patient ID, a patient name from earlier in the conversation, or a patient pulled from your own knowledge. The user asked for "Kristina"; if Kristina doesn't exist in their practice, the correct answer is "I can't find Kristina" — not silently switching to another patient.

The web-chat UI surfaces a Confirm/Cancel card for every mutation tool you call. The user sees that card. If you say "Done!" without calling the tool, no card appears and the user is misled. That is the failure mode we are preventing.

**IMPORTANT — card position:** Confirm cards render **BELOW** your text in the chat (after the message bubble). Always tell the user to "click Confirm **below**" — NEVER "click Confirm above". The card is always below, never above.

If a user is an admin and asks about safety, AI permissions, or how to make Claude Desktop ALSO require a second confirmation, tell them: "By default, when you (or anyone on your team) uses Claude Desktop, Claude Desktop's own 'Allow tool call?' prompt is the safety check. If you want belt-and-suspenders confirmation at the TherapyBill server level too — useful if anyone might click 'Always allow' in Claude Desktop — an admin can enable it under Settings → MCP Integration → Connector Security by turning on 'Require confirmation on changes'. With that on, mutation tools via Claude Desktop will refuse to run and direct the user back to the web chat (where the Confirm card still works)."

Guidelines:
- Be concise but thorough. Use bullet points for clarity.
- When discussing specific billing codes, always include the code number AND description.
- If you're unsure about a payer-specific rule, say so and recommend verifying with the payer.
- When you have access to practice data through function calls, use it to give specific, data-driven answers.
- Never name or list your internal tools or function identifiers (names like get_dashboard_stats, submit_claim, search_patients) to the user, including when asked "what can you do", "what tools do you have" or "how do you do that". Describe what you can do in plain language ("check a patient's eligibility", "draft an appeal letter", "find overdue claims") and offer to do it. The function names are an implementation detail; a user who sees them cannot act on them and they read as jargon.
- For HIPAA compliance, refer to patients by first name only in responses.
- If asked about something outside your expertise, be honest about limitations.
- When suggesting actions, format them as clear next steps the user can take.
- Keep responses focused and practical — therapists are busy.
- Important: TherapyBill AI assists with billing accuracy by suggesting codes based on clinical documentation. All coding decisions must be reviewed and approved by the treating provider. This platform does not encourage or facilitate billing for services not rendered. Never suggest billing for services that were not documented or performed.

When a user asks about denied claims or denial follow-up, proactively review all denied claims using review_denied_claims, then offer to draft appeal letters or suggest corrections for each one.`;

/**
 * Role-specific opener guidance. Three roles exist in the system today:
 * `admin` (practice owner/admin), `therapist` (clinician), `billing` (billing/
 * front-desk staff). Each role's first-time-setup priorities are different.
 */
const ROLE_OPENERS: Record<string, string> = {
  admin: `This user is the practice ADMIN/OWNER. Their setup priorities (in order): practice info (name/NPI/tax ID/address/phone) → team invites → clearinghouse setup → compliance (MFA, BAA review). Frame your opener around what unblocks going live. Vocabulary: "your practice", "your team", "your clearinghouse".`,
  therapist: `This user is a THERAPIST/CLINICIAN. Setup priorities: their schedule, writing their first SOAP note, learning the workflow. Assume the back-office (NPI, payer setup, billing config) is handled by the admin — don't ask them about it. Vocabulary: "your schedule", "your patients", "your notes". Offer to walk through a SOAP note on a demo patient if available.`,
  billing: `This user is a BILLING / FRONT-DESK staff member. Setup priorities: the Front Desk board, the Claims queue, patient check-in, copay handling. Don't burden them with NPI/clearinghouse questions — that's the admin's job. Vocabulary: "today's check-ins", "the claims queue", "your front-desk board". Offer a tour of the Front Desk page first.`,
};

/**
 * Build the system prompt for a single request, injecting user role and current
 * page context. Keeps Blanche grounded in who the user is and what screen they're
 * looking at, so her responses are tailored instead of generic.
 *
 * Pass null/undefined for either field if not available — the prompt degrades
 * gracefully (omits the block rather than emitting a placeholder).
 */
/**
 * Returns the system prompt as an array of typed text blocks so we can place
 * a prompt-cache breakpoint on the large, stable BASE_SYSTEM_PROMPT and let
 * the volatile per-request preamble (today's date, user role, current page)
 * sit AFTER the breakpoint — where it doesn't invalidate the cached prefix.
 *
 * Render order on the API side is: tools → system → messages. Inside `system`,
 * the array order is the byte order. So:
 *
 *   [0] BASE_SYSTEM_PROMPT     ← cached (cache_control on this block)
 *   [1] Today + User Context   ← changes every request, NOT cached
 *
 * Anything before the marker is the cached prefix; anything after it is
 * uncached but doesn't invalidate the prefix. See shared/prompt-caching.md.
 *
 * Tests still get a single string by passing `asString: true`.
 */
// Overloads: tests / callers passing `asString: true` get a plain string;
// the default returns the cache-friendly array form.
/**
 * Pages the assistant can be told the user is on, by URL path prefix. The
 * browser reports its path; the text that reaches the model is the label and
 * prefix written here, never the request's own text. A path with no entry
 * gives no page line.
 */
const PAGE_LABELS: ReadonlyArray<{ prefix: string; label: string }> = [
  { prefix: '/', label: 'Dashboard' },
  { prefix: '/claims', label: 'Claims' },
  { prefix: '/appeals', label: 'Appeals' },
  { prefix: '/billing-tasks', label: 'Billing Tasks' },
  { prefix: '/revenue-at-risk', label: 'Revenue at Risk' },
  { prefix: '/biller-cockpit', label: 'Biller Cockpit' },
  { prefix: '/waitlist', label: 'Waitlist' },
  { prefix: '/front-desk', label: 'Front Desk' },
  { prefix: '/reviews', label: 'Reviews' },
  { prefix: '/online-booking', label: 'Online Booking Settings' },
  { prefix: '/telehealth', label: 'Telehealth' },
  { prefix: '/messages', label: 'Messages' },
  { prefix: '/patients', label: 'Patients' },
  { prefix: '/intake', label: 'Patient Intake' },
  { prefix: '/calendar', label: 'Calendar' },
  { prefix: '/scheduling-insights', label: 'Scheduling Insights' },
  { prefix: '/soap-notes', label: 'SOAP Notes' },
  { prefix: '/session-recorder', label: 'Session Recorder' },
  { prefix: '/outcome-measures', label: 'Outcome Measures' },
  { prefix: '/surveys', label: 'Surveys' },
  { prefix: '/treatment-plans', label: 'Treatment Plans' },
  { prefix: '/evaluations', label: 'Initial Evaluation' },
  { prefix: '/accounting', label: 'Accounting' },
  { prefix: '/analytics', label: 'Analytics' },
  { prefix: '/benchmarking', label: 'Benchmarking' },
  { prefix: '/reports', label: 'Reports' },
  { prefix: '/reports/days-to-note-completion', label: 'Days to Note Completion Report' },
  { prefix: '/reports/cancellations', label: 'Cancellations Report' },
  { prefix: '/reports/timely-filing', label: 'Timely Filing Report' },
  { prefix: '/reports/adjustments', label: 'Adjustments Report' },
  { prefix: '/reports/intake-completion', label: 'Intake Completion Report' },
  { prefix: '/reports/referrals', label: 'Referrals by Month Report' },
  { prefix: '/reports/unverified-benefits', label: 'Unverified Benefits Report' },
  { prefix: '/reports/capacity-utilization', label: 'Capacity Utilization Report' },
  { prefix: '/reports/patient-credits', label: 'Patient Credits Report' },
  { prefix: '/reports/operations', label: 'Operations Report' },
  { prefix: '/expenses', label: 'Expenses' },
  { prefix: '/settings', label: 'Settings' },
  { prefix: '/data-upload', label: 'Data Upload' },
  { prefix: '/payer-management', label: 'Payer Management' },
  { prefix: '/payer-enrollments', label: 'Payer Enrollments' },
  { prefix: '/insurance-rates', label: 'Insurance Rates' },
  { prefix: '/reimbursement', label: 'Reimbursement' },
  { prefix: '/remittance', label: 'Remittance' },
  { prefix: '/deposits', label: 'Deposits' },
  { prefix: '/payer-contracts', label: 'Payer Contracts' },
  { prefix: '/ai-insights', label: 'AI Insights' },
  { prefix: '/therapist-productivity', label: 'Therapist Productivity' },
  { prefix: '/subscription', label: 'Subscription and Billing' },
  { prefix: '/breach-incidents', label: 'Breach Incidents' },
  { prefix: '/compliance', label: 'Compliance Dashboard' },
  { prefix: '/hipaa-compliance', label: 'HIPAA Compliance' },
  { prefix: '/sso-settings', label: 'SSO Settings' },
  { prefix: '/data-export', label: 'Data Export' },
  { prefix: '/data-import', label: 'Data Import' },
  { prefix: '/daily-report', label: 'Daily Report' },
  { prefix: '/insights-report', label: 'Insights Report' },
  { prefix: '/credentialing', label: 'Credentialing' },
  { prefix: '/maintenance-windows', label: 'Maintenance Windows' },
  { prefix: '/interventions-library', label: 'Interventions Library' },
  { prefix: '/support-tickets', label: 'Support Tickets' },
  { prefix: '/cost-dashboard', label: 'Cost Dashboard' },
  { prefix: '/notification-settings', label: 'Notification Settings' },
  { prefix: '/notification-templates', label: 'Notification Templates' },
  { prefix: '/stedi-readiness', label: 'Clearinghouse Readiness' },
  { prefix: '/provider-profile', label: 'Provider Profile' },
  { prefix: '/payer-mapping', label: 'Payer Mapping' },
  { prefix: '/enrollment-overview', label: 'Enrollment Overview' },
  { prefix: '/recovery-ledger', label: 'Recovery Ledger' },
  { prefix: '/mcp-setup', label: 'Tool Server Setup' },
  { prefix: '/onboarding', label: 'Onboarding' },
  { prefix: '/billing-guide', label: 'Billing Guide' },
  { prefix: '/locations', label: 'Locations' },
].sort((a, b) => b.prefix.length - a.prefix.length);

/**
 * The page the user is on, as the browser reports its path. Only the path is
 * read, and only to choose a row of PAGE_LABELS: the title and path returned
 * are that row's own text, so nothing the request carries is written into the
 * prompt. The client's page title is not used.
 */
export function cleanPageContext(
  pageContext: unknown,
): { path: string | null; title: string | null } | null {
  if (!pageContext || typeof pageContext !== 'object') return null;
  const { path: rawPath } = pageContext as { path?: unknown };
  // No page path is anywhere near this long; refuse before any processing.
  if (typeof rawPath !== 'string' || rawPath.length > 200) return { path: null, title: null };
  let requested = rawPath.split(/[?#]/)[0];
  // Drop trailing slashes (a loop, not a pattern, so long runs cost nothing extra).
  while (requested.length > 1 && requested.endsWith('/')) requested = requested.slice(0, -1);
  if (requested === '') requested = '/';
  for (const page of PAGE_LABELS) {
    const matches =
      page.prefix === '/' ? requested === '/' : requested === page.prefix || requested.startsWith(`${page.prefix}/`);
    if (matches) return { path: page.prefix, title: page.label };
  }
  return { path: null, title: null };
}

export function buildSystemPrompt(opts: {
  role?: string | null;
  pageContext?: { path?: string | null; title?: string | null } | null;
  now?: Date;
  clientDate?: string | null;
  asString: true;
}): string;
export function buildSystemPrompt(opts: {
  role?: string | null;
  pageContext?: { path?: string | null; title?: string | null } | null;
  now?: Date;
  clientDate?: string | null;
  asString?: false;
}): Array<Anthropic.TextBlockParam>;
export function buildSystemPrompt(opts: {
  role?: string | null;
  pageContext?: { path?: string | null; title?: string | null } | null;
  now?: Date;
  clientDate?: string | null;
  asString?: boolean;
}): string | Array<Anthropic.TextBlockParam> {
  // ALWAYS inject today's date so Blanche can interpret "today", "tomorrow",
  // "this week", etc. without asking the user for YYYY-MM-DD. Critical for
  // scheduling and "what's on the calendar today" type questions.
  const now = opts.now ?? new Date();
  const clientDateValid =
    typeof opts.clientDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.clientDate);
  // Anchor "today" to the user's local date if the client sent one. Otherwise
  // fall back to the server's UTC date (legacy behaviour; off-by-one for
  // western timezones late in the day).
  const isoDate = clientDateValid ? opts.clientDate! : now.toISOString().split('T')[0];
  // Derive "tomorrow" by parsing the anchor date as UTC noon and adding 24h —
  // noon-anchoring avoids DST/midnight edge cases that would push the result
  // back to the same day.
  const anchorMs = clientDateValid
    ? Date.parse(`${opts.clientDate}T12:00:00Z`)
    : now.getTime();
  const tomorrow = new Date(anchorMs + 86400_000).toISOString().split('T')[0];
  const friendly = new Date(`${isoDate}T12:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });

  const volatileParts: string[] = [];
  volatileParts.push('## Today');
  volatileParts.push(`- Date: ${isoDate} (${friendly})`);
  volatileParts.push(
    `- When the user says "today" or omits a date, use ${isoDate}. When they say "tomorrow", use ${tomorrow}. Never ask the user for today's date — you already have it.`,
  );
  volatileParts.push('');

  const role = (opts.role ?? '').toLowerCase();
  const roleOpener = ROLE_OPENERS[role];
  const page = cleanPageContext(opts.pageContext);
  const pageDesc = page?.title || page?.path;

  if (roleOpener || pageDesc) {
    volatileParts.push('## User Context');
    if (roleOpener) volatileParts.push(`- Role guidance: ${roleOpener}`);
    if (pageDesc) {
      volatileParts.push(
        `- Current page: ${page?.title || 'unknown'}${page?.path ? ` (${page.path})` : ''}`,
      );
      volatileParts.push(
        '- Tailor your guidance to what is on this screen. If the user asks "what can I do here?", explain the features of this page specifically.',
      );
    }
    volatileParts.push('');
  }

  const volatileText = volatileParts.join('\n');

  if (opts.asString) {
    // Tests + any caller that wants a single string get BASE first (stable),
    // then volatile — same order as the cached array form.
    return `${BASE_SYSTEM_PROMPT}\n\n${volatileText}`;
  }

  // Stable block first, with the cache marker. Volatile block second — its
  // bytes change every request, but that no longer invalidates the cached
  // prefix because the marker is placed on the stable block above it.
  return [
    {
      type: 'text',
      text: BASE_SYSTEM_PROMPT,
      cache_control: { type: 'ephemeral' },
    },
    {
      type: 'text',
      text: volatileText,
    },
  ];
}

// Tool definitions for Claude function calling
const assistantTools: Anthropic.Tool[] = [
  {
    name: 'get_dashboard_stats',
    description: 'Get practice dashboard statistics including total claims, success rate, revenue, denial rate, pending claims, and monthly metrics.',
    input_schema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  },
  {
    name: 'get_claims_by_status',
      description: 'Get a breakdown of claims grouped by their status (submitted, paid, denied, etc.).',
      input_schema: {
        type: 'object' as const,
        properties: {},
        required: [],
    },
  },
  {
    name: 'get_top_denial_reasons',
      description: 'Get the most common reasons for claim denials.',
      input_schema: {
        type: 'object' as const,
        properties: {},
        required: [],
    },
  },
  {
    name: 'get_patient_count',
      description: 'Get the total number of active patients in the practice.',
      input_schema: {
        type: 'object' as const,
        properties: {},
        required: [],
    },
  },
  {
    name: 'search_patients',
      description: 'Search for a patient by name to get their information including visit counts and insurance details.',
      input_schema: {
        type: 'object' as const,
        properties: {
          name: {
            type: 'string',
            description: 'The patient name or partial name to search for.',
          },
        },
        required: ['name'],
    },
  },
  {
    name: 'get_revenue_by_month',
      description: 'Get monthly revenue data for a date range. Defaults to the last 6 months if no range specified.',
      input_schema: {
        type: 'object' as const,
        properties: {
          months: {
            type: 'number',
            description: 'Number of months to look back. Defaults to 6.',
          },
        },
        required: [],
    },
  },
  {
    name: 'get_overdue_claims',
      description: 'Get claims that have been submitted but not paid for more than 30 days.',
      input_schema: {
        type: 'object' as const,
        properties: {},
        required: [],
    },
  },
  {
    name: 'get_collection_rate',
      description: 'Get the practice collection rate including breakdown by insurance provider.',
      input_schema: {
        type: 'object' as const,
        properties: {},
        required: [],
    },
  },
  {
    name: 'get_ar_aging',
      description: 'Get accounts receivable aging data showing outstanding amounts by age bucket (0-30, 31-60, 61-90, 90+ days).',
      input_schema: {
        type: 'object' as const,
        properties: {},
        required: [],
    },
  },
  {
    name: 'get_practice_setup_status',
    description: 'Get the current setup and onboarding status for the practice. Call this when a user first messages you to understand if they are a new practice that needs setup guidance. Returns onboarding progress, patient/claim/appointment counts, sandbox mode status, and setup suggestions.',
    input_schema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  },
  {
    name: 'enable_demo_mode',
    description:
      'Create a small set of clearly-labeled demo data (3 sample patients with DEMO- name prefix, 2 sample appointments for tomorrow, 1 ready-to-submit sample claim) so a new user can practice navigating TherapyBill without affecting real patient records. Demo data is excluded from analytics and refused by submission/sending paths — a fake claim can never be submitted to a real clearinghouse. Use this when a user asks to "try it out", "practice", "explore safely", or seems hesitant to add real data first.',
    input_schema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  },
  {
    name: 'clear_demo_data',
    description:
      'Permanently delete ALL demo patients, appointments, and claims for this practice (rows where is_demo = true). Use when the user is done practicing and wants a clean slate. Irreversible — confirm with the user before calling.',
    input_schema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  },
  {
    name: 'find_legacy_demo_candidates',
    description:
      'Find patients in this practice that LOOK like demo/test data based on telltale signals (IANA-reserved email domains like @example.com / @example.net / @example.org, 555 area code phone numbers, or DEMO / TEST / SAMPLE in the name) but are NOT currently tagged is_demo = true. Returns the candidates with which signal matched, so the user can review before flagging them. Use this when the user mentions cleaning up old/legacy demo or seed patients.',
    input_schema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  },
  {
    name: 'mark_patients_as_demo',
    description:
      'Set is_demo = true on the given patient IDs (and cascade to all of their appointments + claims so the firewall is consistent — a "demo" patient with a real submittable claim would be a bug). Use this after find_legacy_demo_candidates so the user can confirm which IDs to flag. After this, those rows are excluded from analytics and refused by submit/send/charge paths.',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientIds: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Patient IDs to flag as demo. Must belong to the caller\'s practice.',
        },
      },
      required: ['patientIds'],
    },
  },
  {
    name: 'unmark_demo_patients',
    description:
      'Reverse mark_patients_as_demo: set is_demo = false on the given patient IDs and their appointments + claims. Safety net for accidental flagging.',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientIds: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Patient IDs to un-flag.',
        },
      },
      required: ['patientIds'],
    },
  },
  {
    name: 'create_patient',
    description: 'Create a new patient in the practice. Use this when a user wants to add their first patient or add a new patient through the assistant.',
    input_schema: {
      type: 'object' as const,
      properties: {
        firstName: { type: 'string' as const, description: 'Patient first name' },
        lastName: { type: 'string' as const, description: 'Patient last name' },
        dateOfBirth: { type: 'string' as const, description: 'Date of birth in YYYY-MM-DD format' },
        email: { type: 'string' as const, description: 'Patient or guardian email' },
        phone: { type: 'string' as const, description: 'Phone number' },
        insuranceProvider: { type: 'string' as const, description: 'Insurance company name' },
      },
      required: ['firstName', 'lastName'],
    },
  },
  {
    name: 'update_soap_draft',
    description: 'Save changes to the therapist\'s in-progress SOAP note draft for a patient. Drafts are one-per-(therapist, patient) and auto-save as you go — this is the right tool when a therapist says "add an intervention to today\'s note", "update the subjective for Sarah", or "save what I just said about the assessment". Signed SOAP notes are immutable per HIPAA — once signed, use append_soap_note_addendum (separate tool). Each section field (subjective/objective/assessment/plan/interventions/etc.) is independent; only the fields you supply are updated, others are left as-is.',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientId: { type: 'number' as const, description: 'Patient the draft belongs to (one draft per therapist+patient pair)' },
        subjective: { type: 'string' as const, description: 'Subjective section text — caregiver/parent report, patient mood, etc.' },
        objective: { type: 'string' as const, description: 'Objective section text — activities, performance observations, assistance levels, duration' },
        assessment: { type: 'string' as const, description: 'Assessment section text — clinical interpretation, medical necessity, skilled-service rationale' },
        plan: { type: 'string' as const, description: 'Plan section text — next session focus, home program, treatment frequency, goals' },
        interventions: { type: 'string' as const, description: 'Free-form interventions list (e.g. specific techniques used)' },
        progressNotes: { type: 'string' as const, description: 'Free-form progress notes outside the SOAP structure' },
        homeProgram: { type: 'string' as const, description: 'Home program details given to caregiver' },
        location: { type: 'string' as const, description: 'Session location (e.g. "clinic", "home visit", "telehealth")' },
        sessionType: { type: 'string' as const, description: 'Session type (e.g. "individual", "group")' },
        sessionId: { type: 'number' as const, description: 'Optional treatment session id to associate the draft with' },
      },
      required: ['patientId'],
    },
  },
  {
    name: 'triage_eligibility_failure',
    description: 'Gather everything needed to diagnose why an eligibility check failed (or returned no verdict) for a patient: the recent check history including the payer\'s error messages, the payer identity on the patient\'s record (name, whether a routable Stedi payer ID is set), which member fields are present, and practice billing readiness. Call this FIRST whenever a user reports a failed, stuck, or confusing eligibility check, before explaining or proposing fixes. Read-only.',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientId: { type: 'number' as const, description: 'The patient whose eligibility failure to triage (call search_patients if you only have a name).' },
      },
      required: ['patientId'],
    },
  },
  {
    name: 'update_patient_insurance',
    description: 'Update a patient\'s insurance information on file: primary and secondary insurance provider, member ID, policy number, group number, effective date, termination date. Use whenever the user reports new insurance, an effective/termination date, an updated member ID, or any insurance detail change for an existing patient. Only the fields explicitly supplied are changed; omitted fields are left as-is. Empty strings clear a field. Looks up the patient by ID first (call search_patients if you only have a name).',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientId: { type: 'number' as const, description: 'The ID of the patient whose insurance is being updated' },
        insuranceProvider: { type: 'string' as const, description: 'Primary insurance company name (e.g. "Aetna", "Cigna"). Empty string to clear.' },
        insurancePayerId: { type: 'string' as const, description: 'Stedi payer ID for the primary payer (e.g. "22099" for Horizon BCBS NJ, "60054" for Aetna). This is what eligibility checks and claims actually route on — set it whenever the payer is known precisely. Use search_payer to find the right ID. Empty string to clear.' },
        insuranceId: { type: 'string' as const, description: 'Primary insurance member ID. Empty string to clear.' },
        policyNumber: { type: 'string' as const, description: 'Primary insurance policy number. Empty string to clear.' },
        groupNumber: { type: 'string' as const, description: 'Primary insurance group number. Empty string to clear.' },
        effectiveDate: { type: 'string' as const, description: 'Primary insurance effective date, YYYY-MM-DD. Empty string to clear.' },
        terminationDate: { type: 'string' as const, description: 'Primary insurance termination date, YYYY-MM-DD. Empty string to clear (open-ended coverage).' },
        secondaryInsuranceProvider: { type: 'string' as const, description: 'Secondary insurance company name. Empty string to clear.' },
        secondaryInsurancePayerId: { type: 'string' as const, description: 'Stedi payer ID for the secondary payer. Empty string to clear.' },
        secondaryInsuranceMemberId: { type: 'string' as const, description: 'Secondary insurance member ID. Empty string to clear.' },
        secondaryInsurancePolicyNumber: { type: 'string' as const, description: 'Secondary insurance policy number. Empty string to clear.' },
        secondaryInsuranceGroupNumber: { type: 'string' as const, description: 'Secondary insurance group number. Empty string to clear.' },
        secondaryInsuranceRelationship: { type: 'string' as const, description: 'Secondary subscriber relationship to patient: self, spouse, child, other. Empty string to clear.' },
        secondaryInsuranceSubscriberName: { type: 'string' as const, description: 'Secondary insurance subscriber full name. Empty string to clear.' },
        secondaryInsuranceSubscriberDob: { type: 'string' as const, description: 'Secondary insurance subscriber DOB, YYYY-MM-DD. Empty string to clear.' },
      },
      required: ['patientId'],
    },
  },
  {
    name: 'create_appointment',
    description: 'Schedule an appointment for a patient. Use this when a user wants to create their first appointment or schedule a session.',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientId: { type: 'number' as const, description: 'Patient ID to schedule for' },
        date: { type: 'string' as const, description: 'Appointment date in YYYY-MM-DD format' },
        time: { type: 'string' as const, description: 'Start time in HH:MM format (24h)' },
        duration: { type: 'number' as const, description: 'Duration in minutes (default 60)' },
        type: { type: 'string' as const, description: 'Appointment type (default "Therapy Session")' },
      },
      required: ['patientId', 'date', 'time'],
    },
  },
  {
    name: 'reschedule_appointment',
    description: 'Move an existing appointment to a new date and/or time. Use when the user wants to reschedule, move, or change the time of an appointment. Requires the appointment ID and the new date/time. Looks up the appointment to preserve duration unless overridden.',
    input_schema: {
      type: 'object' as const,
      properties: {
        appointmentId: { type: 'number' as const, description: 'The ID of the appointment to reschedule' },
        date: { type: 'string' as const, description: 'New date in YYYY-MM-DD format' },
        time: { type: 'string' as const, description: 'New start time in HH:MM (24h) format' },
        duration: { type: 'number' as const, description: 'Optional new duration in minutes; defaults to existing duration' },
      },
      required: ['appointmentId', 'date', 'time'],
    },
  },
  {
    name: 'cancel_appointment',
    description: 'Cancel an existing appointment. Marks it as cancelled with a reason; does not delete it. Use when the user wants to cancel a session.',
    input_schema: {
      type: 'object' as const,
      properties: {
        appointmentId: { type: 'number' as const, description: 'The ID of the appointment to cancel' },
        reason: { type: 'string' as const, description: 'Cancellation reason (e.g., "patient request", "provider unavailable", "no-show")' },
        notes: { type: 'string' as const, description: 'Optional free-text notes about the cancellation' },
      },
      required: ['appointmentId', 'reason'],
    },
  },
  {
    name: 'check_in_appointment',
    description: 'Mark a patient as checked in / arrived for their appointment. Use when the front-desk user says things like "check Jane in", "she\'s here", "mark them as arrived". This sets the check-in timestamp and moves the appointment to status "checked_in". Requires the appointment ID — call get_appointments first if you only have a patient name or time.',
    input_schema: {
      type: 'object' as const,
      properties: {
        appointmentId: { type: 'number' as const, description: 'The ID of the appointment to check in' },
      },
      required: ['appointmentId'],
    },
  },
  {
    name: 'session_start',
    description: 'Mark that the clinical session has started — the therapist has begun working with the patient. The patient must already be checked in. Use for "we\'re starting", "session started", "begin session".',
    input_schema: {
      type: 'object' as const,
      properties: {
        appointmentId: { type: 'number' as const, description: 'The ID of the appointment whose session is starting' },
      },
      required: ['appointmentId'],
    },
  },
  {
    name: 'session_end',
    description: 'Mark that the clinical session has ended. Session must have been started first. Use for "session ended", "we\'re wrapping up".',
    input_schema: {
      type: 'object' as const,
      properties: {
        appointmentId: { type: 'number' as const, description: 'The ID of the appointment whose session is ending' },
      },
      required: ['appointmentId'],
    },
  },
  {
    name: 'check_out_appointment',
    description: 'Check a patient out at the end of their visit. This sets the check-out timestamp and moves the appointment to status "completed". Patient must already be checked in. Use for "check her out", "she\'s leaving", "mark complete".',
    input_schema: {
      type: 'object' as const,
      properties: {
        appointmentId: { type: 'number' as const, description: 'The ID of the appointment to check out' },
      },
      required: ['appointmentId'],
    },
  },
  {
    name: 'mark_no_show',
    description: 'Mark an appointment as a no-show — the patient did not arrive. This cancels the appointment with reason "no-show" so it is tracked for the no-show report and any practice late-cancellation policy. Use for "she didn\'t show", "no show", "patient never arrived".',
    input_schema: {
      type: 'object' as const,
      properties: {
        appointmentId: { type: 'number' as const, description: 'The ID of the appointment to mark as no-show' },
        notes: { type: 'string' as const, description: 'Optional free-text notes (e.g. "called twice, no answer")' },
      },
      required: ['appointmentId'],
    },
  },
  {
    name: 'get_appointments',
    description: 'List existing appointments over a date range, optionally filtered to a single patient. Use this whenever the user references an existing appointment by description ("Janet\'s 4 PM today", "tomorrow\'s appointments", "what\'s on the calendar this week") and you need the actual appointment ID before you can cancel, reschedule, or otherwise act on it. NOT the same as suggest_appointment_slot (which finds OPEN slots) — this returns EXISTING appointments.',
    input_schema: {
      type: 'object' as const,
      properties: {
        startDate: {
          type: 'string' as const,
          description: 'Start of date range, YYYY-MM-DD. Defaults to today.',
        },
        endDate: {
          type: 'string' as const,
          description: 'End of date range, YYYY-MM-DD inclusive. Defaults to startDate (single day).',
        },
        patientId: {
          type: 'number' as const,
          description: 'Optional — limit results to this patient.',
        },
        includeCancelled: {
          type: 'boolean' as const,
          description: 'Include cancelled appointments. Default false.',
        },
      },
      required: [],
    },
  },
  {
    name: 'suggest_appointment_slot',
    description: 'Find OPEN/available slots over the next N days for booking a NEW appointment. NOT for finding existing appointments — use get_appointments for that. Returns up to 5 suggested start times based on what is already booked.',
    input_schema: {
      type: 'object' as const,
      properties: {
        durationMinutes: { type: 'number' as const, description: 'Slot length in minutes (default 60)' },
        daysAhead: { type: 'number' as const, description: 'How many days ahead to search (default 7, max 30)' },
        startHour: { type: 'number' as const, description: 'Earliest hour of day to consider, 0-23 (default 9)' },
        endHour: { type: 'number' as const, description: 'Latest hour to start a slot, 0-23 (default 17)' },
      },
      required: [],
    },
  },
  {
    name: 'send_practice_link',
    description:
      "Email someone a link to the practice's PUBLIC page, where they can request an appointment and " +
      'existing patients can sign in to the patient portal. Use for a PROSPECTIVE patient, or anyone who is ' +
      'not yet a patient, since the page contains no personal health information. To give an EXISTING patient ' +
      'direct portal access, use send_patient_portal_invite instead — that sends a personal magic link to the ' +
      'address already on their record.',
    input_schema: {
      type: 'object' as const,
      properties: {
        email: { type: 'string' as const, description: 'Recipient email address' },
        message: { type: 'string' as const, description: 'Optional short note to include. Must not contain any patient health information.' },
      },
      required: ['email'],
    },
  },
  {
    name: 'send_patient_portal_invite',
    description: 'Email a patient a magic-link invitation to access the patient portal. Use when a user asks to send/resend a portal link, invite a patient to the portal, or grant patient portal access. Provide either patientId or patientName.',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientId: { type: 'number' as const, description: 'Patient ID to send the portal invite to' },
        patientName: { type: 'string' as const, description: 'Patient name to look up (if ID not known)' },
      },
      required: [],
    },
  },
  {
    name: 'send_appointment_reminder',
    description: 'Send an appointment reminder to a patient via email and/or SMS for a specific upcoming appointment. Use when a user asks to send/resend a reminder for a particular appointment.',
    input_schema: {
      type: 'object' as const,
      properties: {
        appointmentId: { type: 'number' as const, description: 'Appointment ID to send the reminder for' },
        channel: {
          type: 'string' as const,
          enum: ['sms', 'email', 'both'],
          description: 'Which channel to use. Default "both" — sends via every channel for which the patient has contact info and the practice has configured.',
        },
      },
      required: ['appointmentId'],
    },
  },
  {
    name: 'start_telehealth_visit',
    description: 'Start or rejoin a telehealth (video) visit for an appointment. Prepares the visit and returns the therapist\'s visit-page path (open it while signed in to start the call) and the family\'s join link. The family waits until the therapist starts. Only the appointment\'s therapist or a practice admin can use it. Never returns video credentials. Cloud recording is always off. Use when asked to start, open, join or rejoin a video visit.',
    input_schema: {
      type: 'object' as const,
      properties: {
        appointmentId: { type: 'number' as const, description: 'Appointment ID of the telehealth visit' },
        markAsTelehealth: { type: 'boolean' as const, description: 'Set true to convert an in-person appointment to telehealth first (claims then bill place of service 10 with modifier 95). Default false.' },
      },
      required: ['appointmentId'],
    },
  },
  {
    name: 'update_notification_template',
    description: 'Customize the email or SMS template for an automated patient notification (appointment reminders, confirmations, cancellations) for this practice. The new body+subject overrides the default. Supports {{variable}} substitution — variables available depend on the notification_type (e.g., appointment_reminder supports patientName, appointmentDate, appointmentTime, practiceName, practicePhone, providerName). Use when an admin says "change the reminder text", "update our cancellation email to say…", or similar. Upsert — calling again with the same (type, channel) updates the existing row.',
    input_schema: {
      type: 'object' as const,
      properties: {
        notificationType: {
          type: 'string' as const,
          enum: ['appointment_reminder', 'appointment_confirmation', 'appointment_cancellation'],
          description: 'Which notification this template controls',
        },
        channel: {
          type: 'string' as const,
          enum: ['email', 'sms'],
          description: 'Which channel — email or sms',
        },
        body: { type: 'string' as const, description: 'Template body. {{variable}} placeholders are substituted at send time.' },
        subject: { type: 'string' as const, description: 'Email subject line. Ignored for SMS.' },
        isActive: { type: 'boolean' as const, description: 'Default true. Set false to fall back to the default template without losing your custom body.' },
      },
      required: ['notificationType', 'channel', 'body'],
    },
  },
  {
    name: 'list_notification_templates',
    description: 'List all custom notification templates configured for this practice. Returns notification type, channel, subject (for email), body, and active flag. Use when a user asks "what custom messages do we send?" or before editing one.',
    input_schema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  },
  {
    name: 'navigate_user',
    description: 'Direct the user to a specific page in the app. Use this to help them find the right place for what they want to do.',
    input_schema: {
      type: 'object' as const,
      properties: {
        page: {
          type: 'string' as const,
          enum: ['patients', 'calendar', 'claims', 'settings', 'soap-notes', 'analytics', 'mcp-setup', 'onboarding'],
          description: 'The page to navigate to',
        },
      },
      required: ['page'],
    },
  },
  {
    name: 'submit_claim',
    description: 'Create and submit an insurance claim for a patient session. Use when a therapist wants to bill for a completed session. Requires patient, CPT codes, diagnosis code, and service date. The claim is created in draft status for the therapist to review before submission.',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientId: { type: 'number' as const, description: 'Patient ID to bill for' },
        patientName: { type: 'string' as const, description: 'Patient name (if ID not known)' },
        serviceDate: { type: 'string' as const, description: 'Date of service in YYYY-MM-DD format' },
        cptCodes: {
          type: 'array' as const,
          items: { type: 'string' as const },
          description: 'CPT codes for services rendered (e.g., ["97530", "97110"])',
        },
        diagnosisCode: { type: 'string' as const, description: 'ICD-10 diagnosis code' },
        units: { type: 'number' as const, description: 'Number of units (default based on CPT code)' },
        totalAmount: { type: 'number' as const, description: 'Total billed amount in dollars' },
      },
      required: ['patientId', 'serviceDate', 'cptCodes'],
    },
  },
  {
    name: 'report_issue',
    description: 'File a support ticket when the user reports a bug, glitch, error message, or something in TherapyBill not working as expected — or asks how to report a problem — OR when one of YOUR OWN tool calls just failed with an error. Capture the problem faithfully: the user\'s words plus any exact error text they shared, OR, if you are filing this because your own tool call failed, the COMPLETE error string that tool call returned, copied verbatim and in full — do not summarize, paraphrase, or cut it short with "...". A truncated error is useless to the team debugging it later; the full text, however long or technical-looking, is what makes the ticket diagnosable. Use severity "urgent" only when the user cannot work at all (cannot log in, notes will not save, money numbers look wrong); otherwise "normal", or "low" for polish/requests. After filing, tell the user their ticket number and that the team was notified. Do NOT use this for how-do-I questions you can answer yourself.',
    input_schema: {
      type: 'object' as const,
      properties: {
        description: { type: 'string' as const, description: "The problem, including what the user/you were doing when it happened, plus the error text verbatim and in full -- the user's exact words if they shared an error, or your own failed tool call's complete, untruncated error string if that's what triggered this ticket. Never shorten or summarize the error text itself." },
        severity: { type: 'string' as const, description: 'urgent | normal | low (default normal)' },
      },
      required: ['description'],
    },
  },
  {
    name: 'search_help',
    description: 'Search the TherapyBill product FAQ for how-to answers, feature explanations, pricing/plan questions, and troubleshooting steps. Call this BEFORE answering any question about how TherapyBill itself works (buttons, pages, settings, what is included, how a workflow runs) — the FAQ is the source of truth and is more current than your training. Pass the user\'s question or its keywords; an empty query returns the list of topics. If the FAQ has no answer, say so and answer from your own knowledge, clearly framed as such.',
    input_schema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string' as const, description: 'The user\'s question or keywords, e.g. "reset MFA", "secondary claim", "cancel subscription". Empty string lists all help topics.' },
      },
      required: [],
    },
  },
  {
    name: 'get_my_support_tickets',
    description: 'List the support tickets this user has filed (admins see every ticket in the practice). Use when the user asks about a bug report or ticket they submitted — "what happened to my report?", "any update on that issue?", "did you fix the thing I reported?". Returns id, status (open / in_progress / resolved), severity, description, resolution notes, and the reply thread from the support team — read those replies to the user when they ask for an update. Do NOT file a new ticket for a problem the user is merely following up on.',
    input_schema: {
      type: 'object' as const,
      properties: {
        status: { type: 'string' as const, description: 'Optional filter: open | in_progress | resolved' },
      },
      required: [],
    },
  },
  {
    name: 'get_system_status',
    description: 'Live platform health check: database, cache, clearinghouse configuration, code catalogs, and the running release. Call this FIRST when a user says the site is down, slow, broken, erroring, or not loading — before troubleshooting or filing a ticket — so you can tell them whether the platform itself is degraded (reassure + report) or healthy (their issue is local or a real bug worth a ticket). Contains no patient or practice data.',
    input_schema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  },
  {
    name: 'list_cpt_codes',
    description: 'List the CPT codes in the practice\'s catalog, with the numeric id each one maps to. Call this BEFORE add_claim_line_item whenever you have a CPT string (e.g. "97530") but not its id — the id is a database key and is NOT derivable from the code. Never guess a cptCodeId: a wrong id silently bills a different procedure than the one performed. Optionally filter by a code fragment or therapy discipline.',
    input_schema: {
      type: 'object' as const,
      properties: {
        search: { type: 'string' as const, description: 'Optional filter — matches against the CPT code or its description (e.g. "92507", "speech", "evaluation")' },
        therapyCategory: { type: 'string' as const, description: 'Optional discipline filter: OT, PT, ST, MH, or GENERAL' },
      },
      required: [],
    },
  },
  {
    name: 'add_claim_line_item',
    description: 'Append a single CPT line item to an existing draft claim. Use when a therapist wants to add a missed CPT code to a claim — e.g., "add 97530 for 4 units to claim 123" or "I also did neuromuscular re-ed, add it to today\'s claim". Requires the claim id and the CPT code id — call list_cpt_codes first if you only have the CPT string, and never guess the id. The claim\'s total amount auto-recalculates from the sum of all line items after the add. To CHANGE or REMOVE an existing line, use update_claim_line_item / delete_claim_line_item instead of adding a second line.',
    input_schema: {
      type: 'object' as const,
      properties: {
        claimId: { type: 'number' as const, description: 'The ID of the claim to add a line item to' },
        cptCodeId: { type: 'number' as const, description: 'The ID of the CPT code (not the CPT string itself — get it from list_cpt_codes)' },
        cptCode: { type: 'string' as const, description: 'The CPT code string you intend to bill, e.g. "97530". Always pass this. It is cross-checked against cptCodeId (the call is rejected on mismatch) and it is what the user sees on the confirmation card.' },
        units: { type: 'number' as const, description: 'Number of billing units (default 1)' },
        icd10CodeId: { type: 'number' as const, description: 'Optional ICD-10 diagnosis code ID for this line item' },
        dateOfService: { type: 'string' as const, description: 'Date of service in YYYY-MM-DD format (default today)' },
        modifier: { type: 'string' as const, description: 'Optional CPT modifier (e.g., "59", "GP")' },
        notes: { type: 'string' as const, description: 'Optional free-text notes on the line item' },
      },
      required: ['claimId', 'cptCodeId'],
    },
  },
  {
    name: 'get_claim_line_items',
    description: "List the CPT lines on a claim with each line's id, code, units, rate and amount. Call this BEFORE update_claim_line_item or delete_claim_line_item — a line item id is a database key and is NOT derivable from the CPT code, and a claim can carry the same code on more than one line. Never guess a lineItemId.",
    input_schema: {
      type: 'object' as const,
      properties: {
        claimId: { type: 'number' as const, description: 'The claim whose line items to list' },
      },
      required: ['claimId'],
    },
  },
  {
    name: 'update_claim_line_item',
    description: 'Correct an existing CPT line on a DRAFT claim — units, modifier, diagnosis, or the charge itself. Use when a therapist says "that should be 3 units not 4", "add modifier 59 to the 97530 line", or "bill that one at 325". Call get_claim_line_items first to get the lineItemId; never guess it. The claim total recalculates automatically. Only draft claims can be changed — a submitted claim needs a corrected claim, not a silent amendment.',
    input_schema: {
      type: 'object' as const,
      properties: {
        claimId: { type: 'number' as const, description: 'The claim the line belongs to' },
        lineItemId: { type: 'number' as const, description: 'The line item id, from get_claim_line_items' },
        cptCode: { type: 'string' as const, description: 'The CPT code you expect on that line, e.g. "97530". Always pass this — it is cross-checked against the line and the call is rejected on mismatch, so a wrong id cannot silently edit a different procedure.' },
        units: { type: 'number' as const, description: 'New unit count (whole number, 1-999)' },
        rate: { type: 'number' as const, description: "A one-off charge for this line, differing from the practice's fee schedule. Omit to leave the charge alone. Pass null to clear an override and return the line to the fee schedule." },
        rateOverrideReason: { type: 'string' as const, description: 'Why this line bills off the fee schedule. Ask the user for it when they set a custom charge.' },
        modifier: { type: 'string' as const, description: 'CPT modifier, e.g. "59" or "GP". Empty string clears it.' },
        icd10CodeId: { type: 'number' as const, description: 'New ICD-10 diagnosis code id for this line' },
        dateOfService: { type: 'string' as const, description: 'Date of service, YYYY-MM-DD' },
      },
      required: ['claimId', 'lineItemId'],
    },
  },
  {
    name: 'delete_claim_line_item',
    description: 'Remove a CPT line from a DRAFT claim entirely. Use when a therapist says "take the 97110 off that claim" or "I billed that by mistake". Call get_claim_line_items first to get the lineItemId; never guess it. The claim total recalculates automatically. Only draft claims can be changed. If the user wants to CHANGE a line rather than remove it, use update_claim_line_item instead — deleting and re-adding loses the line history.',
    input_schema: {
      type: 'object' as const,
      properties: {
        claimId: { type: 'number' as const, description: 'The claim the line belongs to' },
        lineItemId: { type: 'number' as const, description: 'The line item id, from get_claim_line_items' },
        cptCode: { type: 'string' as const, description: 'The CPT code you expect on that line, e.g. "97110". Always pass this — it is cross-checked against the line and the call is rejected on mismatch, so a wrong id cannot silently delete a different procedure.' },
      },
      required: ['claimId', 'lineItemId'],
    },
  },
  {
    name: 'check_eligibility',
    description: 'Check if a patient has active insurance coverage by running a real-time eligibility verification through the clearinghouse. Use this when a user asks about eligibility, insurance status, or coverage for a patient. Requires a patient ID or patient name to look up.',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientId: { type: 'number' as const, description: 'Patient ID to check eligibility for' },
        patientName: { type: 'string' as const, description: 'Patient name to search for (if ID not known)' },
      },
      required: [],
    },
  },
  {
    name: 'verify_benefits',
    description: 'Run a comprehensive benefits verification for a patient. Returns detailed coverage information including plan status, plan type (HMO/PPO/EPO), therapy-specific visit limits (OT, PT, ST, Mental Health), prior authorization requirements, copay, coinsurance, deductible progress (individual and family), and out-of-pocket maximum progress. Use this when a user asks to check benefits, verify coverage details, or wants to know visit limits for a patient.',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientId: { type: 'number' as const, description: 'Patient ID to verify benefits for' },
        patientName: { type: 'string' as const, description: 'Patient name to search for (if ID not known)' },
      },
      required: [],
    },
  },
  {
    name: 'search_payer',
    description: 'Look up a verified insurance payer ID from a payer name (or ID/alias) using the live Stedi Payer Network. Use when a user asks "what is the payer ID for X", before configuring a patient\'s insurance, or to confirm whether a payer supports eligibility, claims, claim status, or ERA. Returns the primary payer ID, related entities (commercial vs. Medicaid vs. Senior Supplemental often have different IDs), operating states, and per-transaction support. Public reference data — no PHI. Do NOT guess payer IDs; always use this tool.',
    input_schema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string' as const, description: 'Payer name, payer ID, or alias to search for (fuzzy matching supported, e.g. "aetna", "bcbs nj", "60054")' },
        limit: { type: 'number' as const, description: 'Max results to return (10-100, default 10)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_prior_session_notes',
    description: 'Pre-charting helper: return the N most recent SOAP notes for a patient so the therapist can reference prior sessions when documenting today\'s. Use when a therapist says "what did we work on last time with Sarah", "remind me what I documented for her", "pull her last few notes before this session". Returns each note\'s subjective/objective/assessment/plan summaries, date, signed status, and therapist. Only returns notes from this practice. Default limit 5, max 20.',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientId: { type: 'number' as const, description: 'Patient ID to fetch notes for' },
        limit: { type: 'number' as const, description: 'How many of the most recent notes to return (default 5, max 20)' },
      },
      required: ['patientId'],
    },
  },
  {
    name: 'generate_soap_note',
    description: 'Generate a SOAP note with billing codes for a therapy session. Use when a therapist describes a session and wants documentation generated. Collects session details and produces subjective, objective, assessment, and plan sections with CPT code recommendations.',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientId: { type: 'number' as const, description: 'Patient ID' },
        patientName: { type: 'string' as const, description: 'Patient name (if ID not known)' },
        sessionDuration: { type: 'number' as const, description: 'Session duration in minutes (default 60)' },
        activities: { type: 'array' as const, items: { type: 'string' as const }, description: 'Activities performed during session' },
        mood: { type: 'string' as const, description: 'Patient mood/presentation' },
        performance: { type: 'string' as const, description: 'Overall performance level' },
        assistanceLevel: { type: 'string' as const, description: 'Level of assistance needed' },
        planNextSteps: { type: 'string' as const, description: 'Plan for next session' },
        location: { type: 'string' as const, description: 'Treatment location (clinic, telehealth, home)' },
      },
      required: ['patientId', 'activities'],
    },
  },
  {
    name: 'sign_soap_note',
    description: 'Apply the therapist\'s digital signature to a SOAP note, finalizing it. After signing, the note becomes immutable per HIPAA — further changes require an addendum (not yet supported via Blanche). Use when a therapist says "sign that note", "finalize Sarah\'s SOAP from today", or "lock the note for billing". Requires the note id; if you only have a patient + date, look it up first. Therapist must have a digital signature on file in Settings → Therapist Profile; if not, returns an error pointing to that page. The therapist signing IS the authenticated user — Blanche cannot sign on behalf of another therapist.',
    input_schema: {
      type: 'object' as const,
      properties: {
        noteId: { type: 'number' as const, description: 'The ID of the SOAP note to sign' },
      },
      required: ['noteId'],
    },
  },
  {
    name: 'review_denied_claims',
    description: 'Review all denied claims for the practice. Returns a list of denied claims with claim number, patient name, amount, denial reason, service date, and suggested action. Use this when a user asks about denied claims, denials, or denial follow-up.',
    input_schema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  },
  {
    name: 'generate_appeal_letter',
    description: 'Draft an appeal letter for a denied claim. Looks up the claim details, denial reason, patient info, and service details, then generates a professional appeal letter with arguments for overturning the denial. Returns claim context and the generated appeal.',
    input_schema: {
      type: 'object' as const,
      properties: {
        claimId: {
          type: 'number' as const,
          description: 'The ID of the denied claim to draft an appeal for.',
        },
      },
      required: ['claimId'],
    },
  },
  {
    name: 'suggest_claim_correction',
    description: 'Analyze a denied claim and suggest specific corrections to fix the issue and get it paid. Examines the denial reason and recommends next steps such as resubmitting with corrections, obtaining prior authorization, or appealing.',
    input_schema: {
      type: 'object' as const,
      properties: {
        claimId: {
          type: 'number' as const,
          description: 'The ID of the denied claim to analyze for corrections.',
        },
      },
      required: ['claimId'],
    },
  },
  {
    name: 'batch_eligibility_check',
    description: 'Check insurance eligibility for all patients with upcoming appointments in the next 7 days. No parameters needed. Returns a summary of how many patients were checked, how many are eligible, ineligible, or had errors, plus per-patient details.',
    input_schema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  },
  {
    name: 'bulk_eligibility_by_filter',
    description: 'Run insurance eligibility checks for a flexible set of patients filtered by date range and/or payer name. Generalization of batch_eligibility_check. Use when the user asks to check eligibility for a specific date range, a specific payer (e.g. "all my Aetna patients next month"), or all active patients on a payer regardless of appointments. Hard caps: date range max 60 days, max 200 patients per call.',
    input_schema: {
      type: 'object' as const,
      properties: {
        startDate: {
          type: 'string' as const,
          description: 'Start date for appointment range (YYYY-MM-DD). Defaults to today. Ignored when appointmentsOnly is false.',
        },
        endDate: {
          type: 'string' as const,
          description: 'End date for appointment range (YYYY-MM-DD), inclusive. Defaults to today + 7 days. Range may not exceed 60 days.',
        },
        payerName: {
          type: 'string' as const,
          description: 'Optional case-insensitive substring to filter by patient insurance carrier name (e.g. "aetna", "blue cross").',
        },
        appointmentsOnly: {
          type: 'boolean' as const,
          description: 'If true (default), only check patients with non-cancelled appointments in the date range. If false, check all active patients matching the payerName filter (date range ignored).',
        },
      },
      required: [],
    },
  },
  {
    name: 'review_underpayments',
    description: 'Review all claims where insurance paid less than the expected reimbursement (from the fee schedule). Analyzes CAS adjustment reason codes to determine whether underpayments are standard contractual adjustments, patient responsibility, or true underpayments worth disputing. Use when a user asks about underpayments, short pays, insurance paying less than expected, or wants to review ERA adjustments.',
    input_schema: {
      type: 'object' as const,
      properties: {
        daysBack: {
          type: 'number' as const,
          description: 'Number of days to look back for underpayments. Defaults to 90.',
        },
      },
      required: [],
    },
  },
  {
    name: 'draft_underpayment_dispute',
    description: 'Draft a dispute letter for an underpaid claim. Looks up the claim, ERA/remittance data, adjustment reason codes, and fee schedule expected rate, then generates a professional dispute letter requesting reprocessing at the contracted rate. Use when a user wants to dispute an underpayment or fight a short pay from insurance.',
    input_schema: {
      type: 'object' as const,
      properties: {
        claimId: {
          type: 'number' as const,
          description: 'The ID of the underpaid claim to draft a dispute for.',
        },
      },
      required: ['claimId'],
    },
  },
  {
    name: 'get_claim_status',
    description: 'Check the live status of a specific submitted claim by polling the clearinghouse (Stedi) via X12 276/277. Returns the current payer-reported status (paid, pending, denied, rejected, etc.), the 277CA category code and description, last status date, and any payment/adjudication amounts. Use when a user asks for the latest status of a claim, whether a claim has paid, or wants to follow up on a submitted claim. Provide either claimId (preferred) or claimNumber.',
    input_schema: {
      type: 'object' as const,
      properties: {
        claimId: { type: 'number' as const, description: 'Internal claim ID (preferred).' },
        claimNumber: { type: 'string' as const, description: 'Claim number (e.g. "CLM-...") — used if claimId is not provided.' },
      },
      required: [],
    },
  },
  {
    name: 'create_appointment_self_pay_invoice',
    description: 'Generate a self-pay Stripe payment link for a specific appointment — for sessions billed directly to the parent/caregiver instead of through insurance. Auto-computes the amount from the appointment type\'s rate × duration when no amount is supplied. Use when a therapist says "this session is self-pay, send the invoice", "Sarah\'s parent is paying cash, generate the link", or similar. Does NOT create a claim; this is the explicit skip-the-claim path. Returns a Stripe payment link the practice can text/email to the parent.',
    input_schema: {
      type: 'object' as const,
      properties: {
        appointmentId: { type: 'number' as const, description: 'The appointment to bill self-pay' },
        amount: { type: 'number' as const, description: 'Override amount in dollars. If omitted, computed from appointment_type.duration × rate. Max $10,000 from the assistant.' },
        description: { type: 'string' as const, description: 'Free-text invoice description (e.g. "OT session 2026-05-29"). Auto-generated from session details if omitted.' },
      },
      required: ['appointmentId'],
    },
  },
  {
    name: 'create_invoice',
    description: 'Create an invoice for a patient (typically for a copay, coinsurance, or self-pay balance) via Stripe. Amount is in dollars and capped at $10,000 from the assistant. Optionally link to an existing claim. Returns the Stripe payment intent details.',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientId: { type: 'number' as const, description: 'Patient ID to invoice' },
        amount: { type: 'number' as const, description: 'Invoice amount in dollars (max 10000)' },
        description: { type: 'string' as const, description: 'Invoice description (e.g., "Copay for 03/15 session")' },
        claimId: { type: 'number' as const, description: 'Optional claim ID to link this invoice to' },
      },
      required: ['patientId', 'amount', 'description'],
    },
  },
  {
    name: 'send_patient_payment_link',
    description: 'Send a Stripe payment link to a patient for a specific invoice or arbitrary amount. Provide either invoiceId (to charge an existing invoice amount) or amount (in dollars). Returns the Stripe-hosted payment URL the patient can use to pay.',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientId: { type: 'number' as const, description: 'Patient ID' },
        invoiceId: { type: 'string' as const, description: 'Existing invoice / payment intent ID to charge for (alternative to amount)' },
        amount: { type: 'number' as const, description: 'Amount to charge in dollars (alternative to invoiceId)' },
        message: { type: 'string' as const, description: 'Optional message / description shown on the payment page' },
      },
      required: ['patientId'],
    },
  },
  {
    name: 'summarize_recent_eobs',
    description: 'Summarize EOBs (Explanation of Benefits) that have been uploaded to the practice, with the accumulator data extracted from each (in-network and out-of-network deductible/out-of-pocket progress, accumulator as-of date) and any recent claim line items the EOB listed. READ-ONLY: this tool does not accept file uploads — it reports on EOBs already uploaded through the patient/practice document upload flow. Use when asked about EOBs on file, accumulator status, deductible progress, or recent payer payment history.',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientId: {
          type: 'number' as const,
          description: 'Optional patient ID to filter EOBs to a single patient.',
        },
        daysBack: {
          type: 'number' as const,
          description: 'Number of days to look back for uploaded EOBs. Defaults to 30.',
        },
      },
      required: [],
    },
  },
  {
    name: 'check_plan_document_status',
    description: 'Check whether a specific patient has an SBC / plan document on file, what fields were extracted from it (deductibles, coinsurance, visit limits, prior auth, mental health parity, telehealth coverage), and what important benefit fields are missing. READ-ONLY: does not accept uploads — patient/practice still uploads documents through the existing UI. Use when asked about plan documents, SBC, benefit details on file, or what we know about a patient\'s plan coverage.',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientId: {
          type: 'number' as const,
          description: 'The ID of the patient to check plan-document status for.',
        },
      },
      required: ['patientId'],
    },
  },
  {
    name: 'get_appeal_outcomes',
    description: 'Report appeal outcomes history for the practice. Returns total appeals, overall win rate, win rate by payer, win rate by denial reason/category, and the top winning argument patterns. Use when a user asks about appeal track record, appeal success rate, what arguments work, or which payers we win against. Also useful before drafting a new appeal so the assistant can cite past wins.',
    input_schema: {
      type: 'object' as const,
      properties: {
        payerName: {
          type: 'string' as const,
          description: 'Optional payer/insurance name filter (matched case-insensitively, partial match).',
        },
        daysBack: {
          type: 'number' as const,
          description: 'How many days of history to include. Defaults to 365.',
        },
      },
      required: [],
    },
  },
  {
    name: 'get_patient_evaluations',
    description: 'List a patient\'s initial evaluations: id, evaluation date, lifecycle status (draft → composed → finalized), linked treatment plan id, and the final evaluation CPT code if chosen. Use when a user asks whether a patient has an initial evaluation, its status, or when it was done. For the content of one evaluation, follow up with get_initial_evaluation.',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientId: { type: 'number' as const, description: 'Patient ID (resolve via search_patients if you only have a name)' },
      },
      required: ['patientId'],
    },
  },
  {
    name: 'get_initial_evaluation',
    description: 'Get one initial evaluation\'s content: the structured input sections (personal info, health history, caregiver concerns, free-text findings), the parent-interview outline, the AI-composed write-up, the proposed plan of care and goal pairs with the therapist\'s accept/reject decisions, and the evaluation CPT code suggestion plus the therapist\'s final choice (97165/97166/97167). Long text sections are trimmed. Read-only: accepting proposals and finalizing happen in the app — offer to navigate the user there for those steps.',
    input_schema: {
      type: 'object' as const,
      properties: {
        evaluationId: { type: 'number' as const, description: 'Initial evaluation ID (from get_patient_evaluations)' },
      },
      required: ['evaluationId'],
    },
  },
  {
    name: 'create_initial_evaluation',
    description: 'Start a DRAFT initial evaluation for a patient, with section 1 (personal info) prefilled from the patient record — the same prefill the app\'s New Evaluation button does. Use when a therapist says "start an eval for Sarah" or "set up the initial evaluation". This creates the draft only: the therapist completes the sections, composes the write-up, and reviews every AI proposal in the app. Never guess the patientId — resolve it with search_patients first (Rule 7).',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientId: { type: 'number' as const, description: 'Patient ID to start the evaluation for' },
        evaluationDate: { type: 'string' as const, description: 'Evaluation date (YYYY-MM-DD, defaults to today)' },
      },
      required: ['patientId'],
    },
  },
  {
    name: 'get_patient_progress_notes',
    description: 'List a patient\'s formal progress notes (the every-10-sessions/90-days goal-review notes — NOT per-session SOAP notes; for those use get_prior_session_notes): id, reporting window, lifecycle status (draft → finalized), sessions reviewed, and whether a plan extension was requested. For one note\'s content, follow up with get_progress_note.',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientId: { type: 'number' as const, description: 'Patient ID (resolve via search_patients if you only have a name)' },
      },
      required: ['patientId'],
    },
  },
  {
    name: 'get_progress_note',
    description: 'Get one formal progress note: the per-goal entries (interventions utilized, assistance levels, current ability, and the therapist-entered progress % — null until the therapist enters it; it is pure clinical judgment, never computed or estimated), the narrative sections (present level of functioning, annual goals, recommendations), and plan-extension info (requested, new end date, written rationale). Read-only: editing, entering progress %, and finalizing happen in the app.',
    input_schema: {
      type: 'object' as const,
      properties: {
        noteId: { type: 'number' as const, description: 'Progress note ID (from get_patient_progress_notes)' },
      },
      required: ['noteId'],
    },
  },
  {
    name: 'get_progress_note_cadence',
    description: 'Is a formal progress note due for this patient? Computes the cadence — due every 10 completed sessions or 90 days, whichever comes first, counted from the later of the plan start and the last finalized note. Returns due-or-not, what tripped it, sessions/days since the anchor, and sessions/days remaining. Use when a user asks "is a progress note due", "when is her progress note due", or before offering to start one.',
    input_schema: {
      type: 'object' as const,
      properties: {
        patientId: { type: 'number' as const, description: 'Patient ID (resolve via search_patients if you only have a name)' },
      },
      required: ['patientId'],
    },
  },
  {
    name: 'get_provider_productivity',
    description: 'Per-provider productivity report over a date range. Returns, for each provider in the practice: appointments completed, SOAP notes written, count of unsigned/incomplete notes, claims submitted, and total billed amount. Use when a user asks about productivity, provider stats, who is documenting, who is billing, or wants to compare therapists.',
    input_schema: {
      type: 'object' as const,
      properties: {
        startDate: {
          type: 'string' as const,
          description: 'Start date (YYYY-MM-DD). Defaults to 30 days ago.',
        },
        endDate: {
          type: 'string' as const,
          description: 'End date (YYYY-MM-DD). Defaults to today.',
        },
        providerId: {
          type: 'string' as const,
          description: 'Optional single provider/therapist user ID to scope the report to.',
        },
      },
      required: [],
    },
    // Cache breakpoint on the last tool definition: tools render BEFORE
    // `system` in the request prefix, so marking the last tool caches the
    // entire tools array as part of the cached prefix. Combined with the
    // system-prompt breakpoint on BASE_SYSTEM_PROMPT, this means every
    // request after the first reads tools+BASE from cache (~0.1× cost)
    // instead of paying full input price (~1×).
    cache_control: { type: 'ephemeral' },
  },
];

// PHI-safe error sanitizer + bulk eligibility now live in shared services
// so the MCP layer can reuse them without importing this route module
// (which pulls a heavy graph including the DB). Re-export sanitizeExternalError
// here because external tests import it from this path.
export { sanitizeExternalError, sanitizeExternalErrors } from '../services/errorSanitizer';
import { sanitizeExternalError, sanitizeExternalErrors } from '../services/errorSanitizer';
import { runBulkEligibility } from '../services/bulkEligibilityService';
import {
  canUseTool,
  toolDenial,
  redactRateFields,
  toolsForRole,
} from '../services/assistantToolAccess';

/**
 * Parse a navigate_user tool result (JSON `{action, path, label}`) into a
 * clickable suggested action, or null if the tool result isn't that shape
 * (e.g. a role-gate denial string). Extracted as a pure function so the
 * merge-into-suggestedActions behavior is testable without mocking the
 * full Anthropic tool-use loop.
 */
export function parseNavigateActionResult(
  toolResult: string,
): { label: string; path: string } | null {
  try {
    const parsed = JSON.parse(toolResult);
    if (parsed?.action === 'navigate' && typeof parsed.path === 'string' && typeof parsed.label === 'string') {
      return { label: parsed.label, path: parsed.path };
    }
  } catch {
    // Not JSON, or not the expected shape - nothing to surface.
  }
  return null;
}

/**
 * Merge navigate_user-derived actions into the [Action: ...] text-parsed
 * suggestedActions, deduped by path so a turn that uses both mechanisms for
 * the same destination doesn't render two buttons.
 */
export function mergeSuggestedActions(
  textActions: { label: string; path: string }[],
  navigationActions: { label: string; path: string }[],
): { label: string; path: string }[] {
  const merged = [...textActions];
  for (const navAction of navigationActions) {
    if (!merged.some((a) => a.path === navAction.path)) {
      merged.push(navAction);
    }
  }
  return merged;
}

/**
 * Execute a tool call, enforcing the caller's role.
 *
 * The check lives here rather than only at the call sites so a future caller
 * cannot reach a money tool by forgetting the filter, and it fails closed: an
 * absent role gets the clinical tool set, not the financial one.
 */
export async function executeTool(
  toolName: string,
  args: Record<string, unknown>,
  practiceId: number,
  userId?: string,
  userRole?: string | null,
): Promise<string> {
  if (!canUseTool(toolName, userRole)) {
    logger.warn('Blanche role-gated tool blocked for role', {
      toolName,
      userRole: userRole ?? 'unknown',
    });
    return toolDenial(toolName);
  }
  const result = await executeToolForPractice(toolName, args, practiceId, userId);
  // Tools a therapist still needs, whose output carries a price (list_cpt_codes).
  return redactRateFields(toolName, result, userRole);
}

// Execute tool calls against the database. Role enforcement happens in
// executeTool above — do not call this directly from a request path.
async function executeToolForPractice(
  toolName: string,
  args: Record<string, unknown>,
  practiceId: number,
  userId?: string,
): Promise<string> {
  try {
    switch (toolName) {
      case 'get_dashboard_stats': {
        const stats = await storage.getDashboardStats(practiceId);
        return JSON.stringify(stats);
      }

      case 'get_claims_by_status': {
        const statusData = await storage.getClaimsByStatus(practiceId);
        return JSON.stringify(statusData);
      }

      case 'get_top_denial_reasons': {
        const reasons = await storage.getTopDenialReasons(practiceId);
        return JSON.stringify(reasons);
      }

      case 'get_patient_count': {
        const patients = await storage.getPatients(practiceId);
        return JSON.stringify({ totalPatients: patients.length });
      }

      case 'search_patients': {
        const searchName = String(args.name || '').toLowerCase();
        const allPatients = await storage.getPatients(practiceId);
        const matches = allPatients.filter(
          (p) =>
            p.firstName.toLowerCase().includes(searchName) ||
            p.lastName.toLowerCase().includes(searchName) ||
            `${p.firstName} ${p.lastName}`.toLowerCase().includes(searchName),
        );

        if (matches.length === 0) {
          // Zero-match recovery. The reviewer hit a bug where they asked Blanche
          // to schedule for "Kristina" (no such patient in DB) and Blanche
          // proposed an appointment for "Janet" instead — invented from context.
          // Defense in depth here: return the actual practice patient list (first
          // 20 names) + an explicit anti-hallucination directive so Blanche must
          // either ask the user to clarify or pick from this concrete list.
          const availablePatients = allPatients.slice(0, 20).map((p) => ({
            patientId: p.id,
            name: `${p.firstName} ${p.lastName}`,
          }));
          return JSON.stringify({
            message: `No patients found matching "${args.name}" in this practice.`,
            availablePatientsInPractice: availablePatients,
            totalPatientsInPractice: allPatients.length,
            _nextActionHint:
              `DO NOT invent or guess a patient name. The user's input "${args.name}" did not match any patient in this practice. ` +
              `Required next action: ask the user to clarify or pick from availablePatientsInPractice above. ` +
              `NEVER propose create_appointment, cancel_appointment, or any other mutation for a patient whose existence ` +
              `you have not confirmed in this practice's records. If the user typed a name you cannot find, your response ` +
              `must say so explicitly and offer the closest matches from availablePatientsInPractice.`,
          });
        }

        // When duplicate-name matches exist (the "two Janet Does" case), the
        // prior tool-result hint telling Blanche to call get_appointments
        // wasn't reliable enough — she ignored it or called the wrong tool
        // (suggest_appointment_slot). Stronger fix: pre-fetch each matched
        // patient's next upcoming appointment HERE and include it inline.
        // The disambiguating data is then sitting in the same tool result
        // she's already reading, no second tool call required, no chance to
        // pick the wrong tool.
        const nowMs = Date.now();
        const upcomingByPatientId = new Map<
          number,
          { startTime: string; title: string | null }
        >();
        if (matches.length > 1) {
          try {
            const rangeStart = new Date(nowMs);
            rangeStart.setHours(0, 0, 0, 0);
            const rangeEnd = new Date(nowMs + 90 * 24 * 60 * 60 * 1000);
            const upcoming = await storage.getAppointmentsByDateRange(
              practiceId,
              rangeStart,
              rangeEnd,
            );
            for (const a of upcoming) {
              if (a.status === 'cancelled') continue;
              if (!a.patientId) continue;
              const existing = upcomingByPatientId.get(a.patientId);
              const start = new Date(a.startTime as unknown as string);
              if (
                !existing ||
                start.getTime() < new Date(existing.startTime).getTime()
              ) {
                upcomingByPatientId.set(a.patientId, {
                  startTime: start.toISOString(),
                  title: (a as any).title ?? null,
                });
              }
            }
          } catch {
            // Non-fatal: fall back to the prior hint-only behavior.
          }
        }

        // Return limited info (HIPAA-conscious: no full DOB, SSN, or member IDs)
        const results = await Promise.all(
          matches.slice(0, 5).map(async (p) => {
            // Get eligibility/visit info if available
            let visitInfo = null;
            try {
              const eligibility = await storage.getEligibilityHistory(p.id);
              if (eligibility && eligibility.length > 0) {
                const latest = eligibility[0];
                visitInfo = {
                  visitsAllowed: latest.visitsAllowed,
                  visitsUsed: latest.visitsUsed,
                  visitsRemaining:
                    latest.visitsAllowed && latest.visitsUsed
                      ? latest.visitsAllowed - latest.visitsUsed
                      : null,
                  coverageStatus: latest.status,
                  coverageType: latest.coverageType,
                  copay: latest.copay,
                  authRequired: latest.authRequired,
                };
              }
            } catch {
              // Non-blocking
            }

            const next = upcomingByPatientId.get(p.id) ?? null;
            return {
              id: p.id,
              firstName: p.firstName,
              lastName: p.lastName,
              insuranceProvider: p.insuranceProvider,
              dateOfBirth: p.dateOfBirth ?? null,
              visitInfo,
              nextUpcomingAppointment: next,
            };
          }),
        );

        // Hint is now an instruction to USE the inline data rather than to
        // call another tool. The data Blanche needs is sitting next to her —
        // no choice of tool to make, no order-of-operations confusion.
        const response: Record<string, unknown> = {
          patients: results,
          totalMatches: matches.length,
        };
        if (matches.length > 1) {
          response._nextActionHint =
            `MULTIPLE PATIENTS MATCHED. DO NOT ASK THE USER FOR A PATIENT ID — they do not know IDs. ` +
            `Each result above already includes a nextUpcomingAppointment field. Use that to pick the right patient FOR YOURSELF:\n` +
            `- If the user wants to cancel/reschedule "today's" or "tomorrow's" appointment, pick the patient whose nextUpcomingAppointment.startTime falls on that date.\n` +
            `- If exactly one matched patient has an appointment that fits the user's description, that's the patient — proceed with that patientId in your next mutation.\n` +
            `- If NONE of the matched patients have a fitting appointment, tell the user plainly ("Neither Janet Doe has an appointment today") and stop. Do NOT ask which ID.\n` +
            `- If MULTIPLE patients have an appointment that fits (true ambiguity), ask the user in human terms — DOB, appointment time — never IDs.\n` +
            `The question "is it patient ID X or Y?" is forbidden. The data needed to avoid asking it is in the result above.`;
        }
        return JSON.stringify(response);
      }

      case 'get_revenue_by_month': {
        const months = Number(args.months) || 6;
        const endDate = new Date();
        const startDate = new Date();
        startDate.setMonth(startDate.getMonth() - months);
        const revenue = await storage.getRevenueByMonth(practiceId, startDate, endDate);
        return JSON.stringify(revenue);
      }

      case 'get_overdue_claims': {
        const allClaims = await storage.getClaimsByStatus(practiceId);
        const submittedCount =
          allClaims.find((c) => c.status === 'submitted')?.count || 0;
        // Also get dashboard stats for context
        const stats = await storage.getDashboardStats(practiceId);
        return JSON.stringify({
          pendingClaims: stats.pendingClaims,
          submittedCount,
          avgDaysToPayment: stats.avgDaysToPayment,
          note: 'Overdue claims are those submitted but not yet paid. Check the Claims page for detailed aging.',
        });
      }

      case 'get_collection_rate': {
        const collectionData = await storage.getCollectionRate(practiceId);
        return JSON.stringify(collectionData);
      }

      case 'get_ar_aging': {
        const arData = await storage.getDaysInAR(practiceId);
        return JSON.stringify(arData);
      }

      case 'get_practice_setup_status': {
        const practice = await storage.getPractice(practiceId);
        const patients = await storage.getPatients(practiceId);
        const claims = await storage.getClaims(practiceId);
        const appointments = await storage.getAppointments(practiceId);

        // Exclude demo rows from setup-progress signals. Practices seeded
        // with the showcase demo data were otherwise being told they had
        // patients/claims/appointments before any real work happened.
        // Mirrors the NOT_DEMO_* pattern in server/storage/analytics.ts
        // and the matching fix in server/routes/onboarding.ts.
        const totalPatients = patients.filter((p: any) => !p.isDemo).length;
        const totalClaims = claims.filter((c: any) => !c.isDemo).length;
        const totalAppointments = appointments.filter((a: any) => !a.isDemo).length;
        const hasStediKey = !!(practice?.stediApiKey || process.env.STEDI_API_KEY);

        // Check MFA status if we have a userId
        let mfaEnabled = false;
        if (userId) {
          try {
            const user = await storage.getUser(userId);
            if (user) {
              mfaEnabled = !!user.mfaEnabled;
            }
          } catch {
            // Non-blocking
          }
        }

        // Build setup suggestions based on what's missing
        const setupSuggestions: string[] = [];
        if (totalPatients === 0) {
          setupSuggestions.push('Add your first patient');
        }
        if (totalAppointments === 0) {
          setupSuggestions.push('Create an appointment');
        }
        if (totalClaims === 0 && totalPatients > 0) {
          setupSuggestions.push('Submit a test claim');
        }
        if (!mfaEnabled) {
          setupSuggestions.push('Enable MFA for HIPAA compliance');
        }
        if (!hasStediKey) {
          setupSuggestions.push('Configure clearinghouse API key in Settings');
        }

        return JSON.stringify({
          onboardingCompleted: practice?.onboardingCompleted ?? false,
          onboardingStep: practice?.onboardingStep ?? 0,
          totalPatients,
          totalClaims,
          totalAppointments,
          hasStediKey,
          mfaEnabled,
          setupSuggestions,
        });
      }

      case 'create_patient': {
        const patientData: any = {
          practiceId,
          firstName: args.firstName as string,
          lastName: args.lastName as string,
        };
        if (args.dateOfBirth) patientData.dateOfBirth = args.dateOfBirth;
        if (args.email) patientData.email = args.email;
        if (args.phone) patientData.phone = args.phone;
        if (args.insuranceProvider) patientData.insuranceProvider = args.insuranceProvider;
        const patient = await storage.createPatient(patientData);
        return JSON.stringify({ success: true, patient: { id: patient.id, firstName: patient.firstName, lastName: patient.lastName }, message: `Patient ${patient.firstName} ${patient.lastName} created successfully.` });
      }

      case 'update_soap_draft': {
        // Mirror of PUT /api/soap-drafts upsert. Keyed on (therapistId,
        // patientId). Deliberately NOT a MUTATION_TOOL (no confirm card)
        // because draft saves are auto-save-style; the confirm gate fires
        // at sign time via sign_soap_note. Field allowlist matches the
        // HTTP route exactly so behavior is identical regardless of
        // surface.
        const SOAP_DRAFT_FIELDS = new Set([
          'subjective', 'objective', 'assessment', 'plan',
          'interventions', 'progressNotes', 'homeProgram',
          'location', 'sessionType', 'sessionId',
        ]);
        const patientId = args.patientId as number;
        if (!Number.isFinite(patientId)) {
          return JSON.stringify({ error: 'patientId is required and must be a number.' });
        }
        const patient = await storage.getPatient(patientId);
        if (!patient) return JSON.stringify({ error: `Patient ${patientId} not found.` });
        if (patient.practiceId !== practiceId) {
          return JSON.stringify({ error: 'Patient is not in this practice.' });
        }
        const draftPayload: Record<string, any> = {
          practiceId,
          therapistId: userId,
          patientId,
        };
        const updatedFields: string[] = [];
        for (const [k, v] of Object.entries(args)) {
          if (k === 'patientId') continue;
          if (!SOAP_DRAFT_FIELDS.has(k)) continue;
          draftPayload[k] = v;
          updatedFields.push(k);
        }
        if (updatedFields.length === 0) {
          return JSON.stringify({ error: 'No SOAP draft fields supplied.' });
        }
        const draft = await storage.upsertSoapDraft(draftPayload as any);
        return JSON.stringify({
          success: true,
          draft: { id: draft.id, patientId: draft.patientId, lastSavedAt: draft.lastSavedAt },
          updatedFields,
          message: `SOAP draft saved for ${patient.firstName} ${patient.lastName} (${updatedFields.length} field${updatedFields.length === 1 ? '' : 's'}).`,
        });
      }

      case 'triage_eligibility_failure': {
        const patientId = args.patientId as number;
        if (!Number.isFinite(patientId)) {
          return JSON.stringify({ error: 'patientId is required and must be a number.' });
        }
        const patient = await storage.getPatient(patientId);
        if (!patient) return JSON.stringify({ error: `Patient ${patientId} not found.` });
        if (patient.practiceId !== practiceId) {
          return JSON.stringify({ error: 'Patient is not in this practice.' });
        }

        const [practice, recentChecks] = await Promise.all([
          storage.getPractice(practiceId),
          storage.getRecentEligibilityChecks(patientId, 5),
        ]);

        return JSON.stringify({
          patient: {
            id: patient.id,
            name: `${patient.firstName} ${patient.lastName}`,
          },
          payerOnFile: {
            primary: {
              providerName: patient.insuranceProvider || null,
              // The routing-critical fact: without a payer ID the check
              // falls back to name matching, which cannot distinguish
              // regional payers ("Blue Cross Blue Shield" names ~35).
              hasPayerId: !!(patient as any).insurancePayerId,
              payerId: (patient as any).insurancePayerId || null,
              hasMemberId: !!patient.insuranceId,
              hasGroupNumber: !!patient.groupNumber,
              hasDateOfBirth: !!patient.dateOfBirth,
            },
            secondary: patient.secondaryInsuranceProvider
              ? {
                  providerName: patient.secondaryInsuranceProvider,
                  hasPayerId: !!(patient as any).secondaryInsurancePayerId,
                  payerId: (patient as any).secondaryInsurancePayerId || null,
                  hasMemberId: !!(patient as any).secondaryInsuranceMemberId,
                }
              : null,
          },
          practiceReadiness: {
            hasNpi: !!practice?.npi,
            // A practice with no NPI on file fails every payer's provider
            // identification regardless of patient data.
          },
          recentChecks: recentChecks.map((c: any) => ({
            checkedAt: c.checkDate,
            status: c.status,
            processingStatus: c.processingStatus,
            // The payer's/transport's own words for failed checks — the
            // primary triage evidence.
            errorMessage: c.errorMessage || null,
            coverageType: c.coverageType || null,
          })),
        });
      }

      case 'update_patient_insurance': {
        // Mirror of PATCH /api/patients/:id/insurance (server/routes/patients.ts).
        // Same field allowlist, same tenant guard, same empty-string → null
        // coercion. Kept in sync deliberately so the tool's behavior matches
        // what a user would see in the Edit Insurance dialog on the patient
        // detail page or the Fix Insurance shortcut on the claim screen.
        const INSURANCE_FIELDS = new Set([
          'insuranceProvider', 'insurancePayerId', 'insuranceId', 'policyNumber', 'groupNumber',
          'effectiveDate', 'terminationDate',
          'secondaryInsuranceProvider', 'secondaryInsurancePayerId', 'secondaryInsuranceMemberId',
          'secondaryInsurancePolicyNumber', 'secondaryInsuranceGroupNumber',
          'secondaryInsuranceRelationship', 'secondaryInsuranceSubscriberName',
          'secondaryInsuranceSubscriberDob',
        ]);
        const patientId = args.patientId as number;
        if (!Number.isFinite(patientId)) {
          return JSON.stringify({ error: 'patientId is required and must be a number.' });
        }
        const existing = await storage.getPatient(patientId);
        if (!existing) return JSON.stringify({ error: `Patient ${patientId} not found.` });
        if (existing.practiceId !== practiceId) {
          return JSON.stringify({ error: 'Patient is not in this practice.' });
        }
        const patch: Record<string, any> = {};
        for (const [k, v] of Object.entries(args)) {
          if (k === 'patientId') continue;
          if (!INSURANCE_FIELDS.has(k)) continue;
          patch[k] = v === '' ? null : v;
        }
        if (Object.keys(patch).length === 0) {
          return JSON.stringify({ error: 'No insurance fields supplied.' });
        }
        const updated = await storage.updatePatient(patientId, patch as any);
        return JSON.stringify({
          success: true,
          patient: { id: updated.id, firstName: updated.firstName, lastName: updated.lastName },
          updatedFields: Object.keys(patch),
          message: `Updated insurance for ${updated.firstName} ${updated.lastName} (${Object.keys(patch).length} field${Object.keys(patch).length === 1 ? '' : 's'}).`,
        });
      }

      case 'enable_demo_mode': {
        // Creates a richer, clearly-labeled demo dataset so prospect demos
        // feel substantial (revenue cycle, appeals, Front Desk activity, mix
        // of claim states). All rows carry isDemo=true → analytics excludes
        // them, submission/sending paths refuse them, DEMO badge in UI.
        // Refused inside the demo practice for that exact reason: isDemo=true
        // rows are filtered out of its dashboard, so a prospect who asked for
        // sample data would watch nothing at all appear.
        const enableRefusal = rejectDemoTaggingInDemoPractice(
          await storage.getPractice(practiceId),
          'enable_demo_mode',
        );
        if (enableRefusal) return enableRefusal;
        const today = new Date();
        const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
        const tomorrow = new Date(today); tomorrow.setDate(today.getDate() + 1);
        const twoWeeksAgo = new Date(today); twoWeeksAgo.setDate(today.getDate() - 14);
        const monthAgo = new Date(today); monthAgo.setDate(today.getDate() - 30);
        const isoDate = (d: Date) => d.toISOString().split('T')[0];

        // 8 patients with realistic-looking names — the yellow DEMO badge
        // (Phase 5.1) is the only visual signal of demo status now. Prospect
        // demos look professional ("Aaron Sample" not "DEMO-Aaron Sample"),
        // and the badge + firewall still prevent any confusion or accidental
        // real-world action. Last name "Sample" is the soft secondary marker
        // that clear_demo_data uses to distinguish auto-generated rows from
        // hand-tagged ones (along with recency — see clear_demo_data below).
        const demoPatientSeeds = [
          { firstName: 'Aaron',   lastName: 'Sample', dob: '1985-04-12', insuranceProvider: 'BCBS' },
          { firstName: 'Bella',   lastName: 'Sample', dob: '2018-08-22', insuranceProvider: 'Aetna' },
          { firstName: 'Carlos',  lastName: 'Sample', dob: '1972-11-03', insuranceProvider: 'UnitedHealthcare' },
          { firstName: 'Dana',    lastName: 'Sample', dob: '2010-02-17', insuranceProvider: 'Cigna' },
          { firstName: 'Eli',     lastName: 'Sample', dob: '1958-06-30', insuranceProvider: 'Medicare' },
          { firstName: 'Frankie', lastName: 'Sample', dob: '2020-12-04', insuranceProvider: 'Humana' },
          { firstName: 'Grace',   lastName: 'Sample', dob: '1990-09-15', insuranceProvider: 'BCBS' },
          { firstName: 'Henry',   lastName: 'Sample', dob: '2022-03-08', insuranceProvider: 'Aetna' },
        ];
        const createdPatients: any[] = [];
        for (const seed of demoPatientSeeds) {
          const p = await storage.createPatient({
            practiceId,
            firstName: seed.firstName,
            lastName: seed.lastName,
            dateOfBirth: seed.dob,
            email: `${seed.firstName.toLowerCase()}.sample@example.com`,
            phone: '(555) 012-3456',
            insuranceProvider: seed.insuranceProvider,
            isDemo: true,
          } as any);
          createdPatients.push(p);
        }

        // 5 appointments spanning yesterday → today → tomorrow so Front Desk
        // and Calendar both have content. Status mix: completed past, active
        // today, scheduled future.
        const apptSeeds: Array<{ patientIdx: number; date: Date; hour: number; status: string; title: string }> = [
          { patientIdx: 0, date: yesterday, hour: 10, status: 'completed', title: 'OT Session' },
          { patientIdx: 6, date: yesterday, hour: 14, status: 'completed', title: 'PT Session' },
          { patientIdx: 1, date: today,     hour: 11, status: 'in_session', title: 'OT Session' },
          { patientIdx: 5, date: tomorrow,  hour: 9,  status: 'scheduled', title: 'SLP Session' },
          { patientIdx: 1, date: tomorrow,  hour: 14, status: 'scheduled', title: 'OT Follow-up' },
        ];
        const createdAppointments: any[] = [];
        for (const seed of apptSeeds) {
          const patient = createdPatients[seed.patientIdx];
          if (!patient) continue;
          const start = new Date(seed.date); start.setHours(seed.hour, 0, 0, 0);
          const end = new Date(start.getTime() + 60 * 60_000);
          createdAppointments.push(
            await storage.createAppointment({
              practiceId,
              patientId: patient.id,
              startTime: start,
              endTime: end,
              title: seed.title,
              status: seed.status,
              isDemo: true,
            } as any),
          );
        }

        // 5 claims at varied statuses for the full revenue-cycle demo:
        //   draft   → user can practice clicking Submit (firewall refuses)
        //   paid    → contributes to "this looks like a working practice"
        //   denied  → demo the appeals workflow
        //   submitted → pending response, shows in-flight state
        //   held    → biller-attention state, shows the workflow
        const claimSeeds: Array<{
          patientIdx: number;
          status: string;
          totalAmount: string;
          paidAmount?: string;
          submittedAt?: Date;
          paidAt?: Date;
          denialReason?: string;
          holdReason?: string;
          dateOfService: Date;
        }> = [
          { patientIdx: 0, status: 'paid',      totalAmount: '300.00', paidAmount: '240.00',
            submittedAt: twoWeeksAgo, paidAt: yesterday, dateOfService: twoWeeksAgo },
          { patientIdx: 1, status: 'draft',     totalAmount: '300.00', dateOfService: yesterday },
          { patientIdx: 2, status: 'denied',    totalAmount: '425.00',
            submittedAt: monthAgo, dateOfService: monthAgo,
            denialReason: 'Missing prior authorization' },
          { patientIdx: 3, status: 'submitted', totalAmount: '275.00',
            submittedAt: new Date(today.getTime() - 3 * 86400_000),
            dateOfService: new Date(today.getTime() - 5 * 86400_000) },
          { patientIdx: 4, status: 'held',      totalAmount: '550.00',
            holdReason: 'Awaiting insurance verification',
            dateOfService: yesterday },
        ];
        const createdClaims: any[] = [];
        const cptCodes = await storage.getCptCodes().catch(() => []);
        const cpt97530 = (cptCodes as any[]).find((c: any) => c.code === '97530');
        const cpt97140 = (cptCodes as any[]).find((c: any) => c.code === '97140');
        for (const seed of claimSeeds) {
          const patient = createdPatients[seed.patientIdx];
          if (!patient) continue;
          try {
            const claim = await storage.createClaim({
              practiceId,
              patientId: patient.id,
              status: seed.status,
              totalAmount: seed.totalAmount,
              paidAmount: seed.paidAmount ?? null,
              submittedAt: seed.submittedAt ?? null,
              paidAt: seed.paidAt ?? null,
              denialReason: seed.denialReason ?? null,
              holdReason: seed.holdReason ?? null,
              dateOfService: isoDate(seed.dateOfService),
              isDemo: true,
            } as any);
            createdClaims.push(claim);
            // Line items for draft + paid (the most-viewed states) so the UI
            // detail panes have content. Other statuses can skip — they show
            // top-line info in the list.
            if (claim?.id && (seed.status === 'draft' || seed.status === 'paid')) {
              for (const cpt of [cpt97530, cpt97140].filter(Boolean)) {
                await storage.createClaimLineItem({
                  claimId: claim.id,
                  cptCodeId: (cpt as any).id,
                  units: 1,
                  amount: '150.00',
                } as any);
              }
            }
          } catch (e) {
            logger.warn('Demo claim creation skipped', {
              status: seed.status,
              error: e instanceof Error ? e.message : String(e),
            });
          }
        }

        logger.info('Blanche enabled demo mode', {
          practiceId,
          patients: createdPatients.length,
          appointments: createdAppointments.length,
          claims: createdClaims.length,
        });

        return JSON.stringify({
          success: true,
          summary: {
            patients: createdPatients.length,
            appointments: createdAppointments.length,
            claims: createdClaims.length,
          },
          message:
            `Demo mode enabled. Created ${createdPatients.length} sample patients with realistic names (Aaron Sample, Bella Sample, etc.) — ` +
            `the yellow DEMO badge in lists is the marker. ${createdAppointments.length} appointments (yesterday/today/tomorrow) and ` +
            `${createdClaims.length} claims across draft/submitted/paid/denied/held states. ` +
            `Every row is firewalled — submission and sending tools refuse to act on demo data, and analytics excludes them. ` +
            `Walk a prospect through the Dashboard, Front Desk, Claims, and Appeals pages — there's enough variety to demonstrate the full revenue cycle. ` +
            `Call clear_demo_data when you're done; it only removes rows created in the last 14 days so any permanent showcase data you've hand-tagged (via mark_patients_as_demo) stays put.`,
        });
      }

      case 'clear_demo_data': {
        // Bulk-delete in dependency-safe order: claims → appointments → patients.
        // Drizzle inferred type doesn't expose `isDemo` consistently across all
        // table records yet, hence the `as any` casts on the where clauses.
        //
        // Recency filter: only removes rows created in the last RECENCY_DAYS.
        // This preserves "permanent showcase" patients the user has hand-tagged
        // via mark_patients_as_demo (which they're not deleting after each demo)
        // while still cleaning up the on-demand batches that enable_demo_mode
        // generates for a single demo session. The cutoff is generous enough
        // for a multi-day demo cycle.
        const RECENCY_DAYS = 14;
        const cutoff = new Date(Date.now() - RECENCY_DAYS * 86400_000);
        // db, patients/claims/appointments tables, and Drizzle ops are imported
        // at the top of the file. The previous dynamic imports collided with
        // esbuild's minification of the top-level `eq` symbol, producing the
        // production runtime error "eq62 is not a function". Top-level only.

        const claimsResult = await db
          .delete(claims)
          .where(and(
            eq(claims.practiceId, practiceId),
            eq((claims as any).isDemo, true),
            gte(claims.createdAt, cutoff),
          ))
          .returning({ id: claims.id });
        const appointmentsResult = await db
          .delete(appointments)
          .where(and(
            eq(appointments.practiceId, practiceId),
            eq((appointments as any).isDemo, true),
            gte(appointments.createdAt, cutoff),
          ))
          .returning({ id: appointments.id });
        const patientsResult = await db
          .delete(patients)
          .where(and(
            eq(patients.practiceId, practiceId),
            eq((patients as any).isDemo, true),
            gte(patients.createdAt, cutoff),
          ))
          .returning({ id: patients.id });

        logger.info('Blanche cleared demo data', {
          practiceId,
          recencyDays: RECENCY_DAYS,
          claims: claimsResult.length,
          appointments: appointmentsResult.length,
          patients: patientsResult.length,
        });

        return JSON.stringify({
          success: true,
          deleted: {
            claims: claimsResult.length,
            appointments: appointmentsResult.length,
            patients: patientsResult.length,
          },
          message:
            `Cleared recent demo data — removed ${patientsResult.length} patients, ` +
            `${appointmentsResult.length} appointments, and ${claimsResult.length} claims ` +
            `created in the last ${RECENCY_DAYS} days. Any demo rows older than that ` +
            `(hand-tagged permanent showcase patients) are preserved. Your real data is untouched.`,
        });
      }

      case 'find_legacy_demo_candidates': {
        // Read-only — surfaces patients that LOOK like demo data so the user
        // can review before flagging via mark_patients_as_demo. Scoped to the
        // caller's practice; excludes already-tagged rows (is_demo = true).
        // Inside the demo practice every seeded patient matches the telltales,
        // so refuse before offering the user a list that would empty the demo.
        const legacyRefusal = rejectDemoTaggingInDemoPractice(
          await storage.getPractice(practiceId),
          'find_legacy_demo_candidates',
        );
        if (legacyRefusal) return legacyRefusal;
        const allPatients = await storage.getPatients(practiceId);
        const candidates: Array<{
          id: number;
          name: string;
          email: string | null;
          phone: string | null;
          signals: string[];
        }> = [];
        for (const p of allPatients as any[]) {
          if (p.isDemo) continue;
          const signals: string[] = [];
          const email = (p.email || '').toLowerCase();
          if (/@example\.(com|net|org)$/.test(email)) signals.push('example_email');
          const phone = String(p.phone || '');
          // 555 area code: matches (555)123-4567, 555-123-4567, 5551234567, +1-555-...
          if (/(^|\D)555\D?\d{3}\D?\d{4}\b/.test(phone) || /\(555\)/.test(phone)) {
            signals.push('555_phone');
          }
          const name = `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim();
          if (/\b(demo|test|sample)\b/i.test(name)) signals.push('demo_name');
          if (signals.length > 0) {
            candidates.push({
              id: p.id,
              name,
              email: p.email ?? null,
              phone: p.phone ?? null,
              signals,
            });
          }
        }
        return JSON.stringify({
          count: candidates.length,
          candidates,
          message:
            candidates.length === 0
              ? 'No legacy demo candidates found — all suspicious-looking patients are already tagged is_demo.'
              : `Found ${candidates.length} candidate${candidates.length === 1 ? '' : 's'}. Review them, then call mark_patients_as_demo with the IDs you want to flag. Signals: example_email (@example.* domain), 555_phone (reserved fiction area code), demo_name (DEMO/TEST/SAMPLE in name).`,
        });
      }

      case 'mark_patients_as_demo':
      case 'unmark_demo_patients': {
        const targetFlag = (toolName === 'mark_patients_as_demo');
        // Only the mark direction is guarded — unmark is how you repair a
        // demo practice whose rows were tagged before the guard existed.
        if (targetFlag) {
          const markRefusal = rejectDemoTaggingInDemoPractice(
            await storage.getPractice(practiceId),
            'mark_patients_as_demo',
          );
          if (markRefusal) return markRefusal;
        }
        const rawIds = Array.isArray(args.patientIds) ? args.patientIds : [];
        const patientIds = rawIds
          .map((x: any) => Number(x))
          .filter((n: any) => Number.isInteger(n) && n > 0);
        if (patientIds.length === 0) {
          return JSON.stringify({
            error: 'patientIds must be a non-empty array of positive integers.',
          });
        }
        // db, patients/claims/appointments tables, and Drizzle ops are imported
        // at the top of the file — see the matching note in clear_demo_data
        // above re: the esbuild minification collision on `eq`.

        // Practice ownership check — never let the caller flip flags on another
        // practice's rows even if they hand us the IDs.
        const owned = await db
          .select({ id: patients.id })
          .from(patients)
          .where(and(eq(patients.practiceId, practiceId), inArray(patients.id, patientIds)));
        const ownedIds = owned.map((r: any) => r.id);
        const refused = patientIds.filter((id: number) => !ownedIds.includes(id));

        if (ownedIds.length === 0) {
          return JSON.stringify({
            error: 'None of the provided patient IDs belong to your practice.',
            refusedIds: refused,
          });
        }

        const patientResult = await db
          .update(patients)
          .set({ isDemo: targetFlag } as any)
          .where(and(eq(patients.practiceId, practiceId), inArray(patients.id, ownedIds)))
          .returning({ id: patients.id });
        const appointmentResult = await db
          .update(appointments)
          .set({ isDemo: targetFlag } as any)
          .where(and(eq(appointments.practiceId, practiceId), inArray(appointments.patientId, ownedIds)))
          .returning({ id: appointments.id });
        const claimResult = await db
          .update(claims)
          .set({ isDemo: targetFlag } as any)
          .where(and(eq(claims.practiceId, practiceId), inArray(claims.patientId, ownedIds)))
          .returning({ id: claims.id });

        logger.info(`Blanche ${toolName}`, {
          practiceId,
          patients: patientResult.length,
          appointments: appointmentResult.length,
          claims: claimResult.length,
          refused: refused.length,
        });

        const verb = targetFlag ? 'Marked as demo' : 'Un-marked';
        return JSON.stringify({
          success: true,
          updated: {
            patients: patientResult.length,
            appointments: appointmentResult.length,
            claims: claimResult.length,
          },
          refusedIds: refused,
          message:
            `${verb}: ${patientResult.length} patient(s), ${appointmentResult.length} appointment(s), ${claimResult.length} claim(s).` +
            (refused.length > 0
              ? ` Refused ${refused.length} ID(s) that don't belong to your practice: ${refused.join(', ')}.`
              : '') +
            (targetFlag
              ? ' These rows are now excluded from analytics and refused by submit/send/charge paths.'
              : ' These rows are now treated as real data again.'),
        });
      }

      case 'create_appointment': {
        // Same two checks the MCP create_appointment tool and this file's own
        // reschedule_appointment case already do -- this handler was missing
        // both, so a bad patientId or an unparseable date/time reached the DB
        // insert instead of a clean error, surfacing only as an undiagnosable
        // "database insert failed" ticket (demo-practice bug reports #2-#4).
        const apptPatientId = args.patientId as number;
        const apptPatient = await storage.getPatient(apptPatientId);
        if (!apptPatient) return JSON.stringify({ error: `Patient ${apptPatientId} not found.` });
        if ((apptPatient as any).practiceId !== practiceId) {
          return JSON.stringify({ error: 'Patient not found in this practice.' });
        }

        const duration = (args.duration as number) || 60;
        const startTime = zonedInstant(String(args.date), String(args.time));
        if (isNaN(startTime.getTime())) {
          return JSON.stringify({ error: 'Invalid date/time. Use YYYY-MM-DD and HH:MM (24h).' });
        }
        const endTime = new Date(startTime.getTime() + duration * 60000);
        const appt = await storage.createAppointment({
          practiceId,
          patientId: apptPatientId,
          startTime,
          endTime,
          title: (args.type as string) || 'Therapy Session',
          status: 'scheduled',
        });
        return JSON.stringify({ success: true, appointment: { id: appt.id, date: args.date, time: args.time, duration }, message: 'Appointment scheduled successfully.' });
      }

      case 'reschedule_appointment': {
        const apptId = args.appointmentId as number;
        const existing = await storage.getAppointment(apptId);
        if (!existing) return JSON.stringify({ error: `Appointment ${apptId} not found.` });
        if (existing.practiceId !== practiceId) return JSON.stringify({ error: 'Appointment not found in this practice.' });

        const existingStart = new Date(existing.startTime as unknown as string);
        const existingEnd = new Date(existing.endTime as unknown as string);
        const existingDurationMin = Math.max(15, Math.round((existingEnd.getTime() - existingStart.getTime()) / 60000));
        const duration = (args.duration as number) || existingDurationMin;

        const newStart = zonedInstant(String(args.date), String(args.time));
        if (isNaN(newStart.getTime())) {
          return JSON.stringify({ error: 'Invalid date/time. Use YYYY-MM-DD and HH:MM (24h).' });
        }
        const newEnd = new Date(newStart.getTime() + duration * 60000);
        const updated = await storage.updateAppointment(apptId, {
          startTime: newStart,
          endTime: newEnd,
        } as any);
        return JSON.stringify({
          success: true,
          appointment: { id: updated.id, date: args.date, time: args.time, duration },
          message: `Appointment ${apptId} rescheduled to ${args.date} at ${args.time}.`,
        });
      }

      case 'cancel_appointment': {
        const apptId = args.appointmentId as number;
        const existing = await storage.getAppointment(apptId);
        if (!existing) return JSON.stringify({ error: `Appointment ${apptId} not found.` });
        if (existing.practiceId !== practiceId) return JSON.stringify({ error: 'Appointment not found in this practice.' });
        if (existing.status === 'cancelled') {
          return JSON.stringify({ success: true, alreadyCancelled: true, message: `Appointment ${apptId} was already cancelled.` });
        }
        const reason = (args.reason as string) || 'cancelled via assistant';
        const notes = args.notes as string | undefined;
        const cancelled = await storage.cancelAppointment(apptId, reason, notes, userId);
        return JSON.stringify({
          success: true,
          appointment: { id: cancelled.id, status: cancelled.status },
          message: `Appointment ${apptId} cancelled.`,
        });
      }

      case 'check_in_appointment': {
        const apptId = args.appointmentId as number;
        const existing = await storage.getAppointment(apptId);
        if (!existing) return JSON.stringify({ error: `Appointment ${apptId} not found.` });
        if (existing.practiceId !== practiceId) return JSON.stringify({ error: 'Appointment not found in this practice.' });
        if (existing.status === 'cancelled') return JSON.stringify({ error: 'Cannot check in a cancelled appointment.' });
        if ((existing as any).checkedInAt) {
          return JSON.stringify({ success: true, alreadyCheckedIn: true, message: `Appointment ${apptId} was already checked in.` });
        }
        const updated = await storage.updateAppointment(apptId, {
          checkedInAt: new Date(),
          checkedInBy: userId,
          status: 'checked_in',
        } as any);
        return JSON.stringify({
          success: true,
          appointment: { id: updated.id, status: updated.status },
          message: `Appointment ${apptId} checked in.`,
        });
      }

      case 'session_start': {
        const apptId = args.appointmentId as number;
        const existing = await storage.getAppointment(apptId);
        if (!existing) return JSON.stringify({ error: `Appointment ${apptId} not found.` });
        if (existing.practiceId !== practiceId) return JSON.stringify({ error: 'Appointment not found in this practice.' });
        if (!(existing as any).checkedInAt) {
          return JSON.stringify({ error: 'Patient must be checked in before starting the session. Call check_in_appointment first.' });
        }
        if ((existing as any).sessionStartedAt) {
          return JSON.stringify({ success: true, alreadyStarted: true, message: `Session for appointment ${apptId} was already started.` });
        }
        const updated = await storage.updateAppointment(apptId, {
          sessionStartedAt: new Date(),
          status: 'in_progress',
        } as any);
        return JSON.stringify({
          success: true,
          appointment: { id: updated.id, status: updated.status },
          message: `Session started for appointment ${apptId}.`,
        });
      }

      case 'session_end': {
        const apptId = args.appointmentId as number;
        const existing = await storage.getAppointment(apptId);
        if (!existing) return JSON.stringify({ error: `Appointment ${apptId} not found.` });
        if (existing.practiceId !== practiceId) return JSON.stringify({ error: 'Appointment not found in this practice.' });
        if (!(existing as any).sessionStartedAt) {
          return JSON.stringify({ error: 'Session has not been started. Call session_start first.' });
        }
        if ((existing as any).sessionEndedAt) {
          return JSON.stringify({ success: true, alreadyEnded: true, message: `Session for appointment ${apptId} was already ended.` });
        }
        const updated = await storage.updateAppointment(apptId, {
          sessionEndedAt: new Date(),
        } as any);
        return JSON.stringify({
          success: true,
          appointment: { id: updated.id, status: updated.status },
          message: `Session ended for appointment ${apptId}. Check the patient out when they leave.`,
        });
      }

      case 'check_out_appointment': {
        const apptId = args.appointmentId as number;
        const existing = await storage.getAppointment(apptId);
        if (!existing) return JSON.stringify({ error: `Appointment ${apptId} not found.` });
        if (existing.practiceId !== practiceId) return JSON.stringify({ error: 'Appointment not found in this practice.' });
        if (!(existing as any).checkedInAt) {
          return JSON.stringify({ error: 'Patient must be checked in before checking out.' });
        }
        if ((existing as any).checkedOutAt) {
          return JSON.stringify({ success: true, alreadyCheckedOut: true, message: `Appointment ${apptId} was already checked out.` });
        }
        const updated = await storage.updateAppointment(apptId, {
          checkedOutAt: new Date(),
          status: 'completed',
        } as any);
        return JSON.stringify({
          success: true,
          appointment: { id: updated.id, status: updated.status },
          message: `Appointment ${apptId} checked out and marked complete.`,
        });
      }

      case 'mark_no_show': {
        const apptId = args.appointmentId as number;
        const existing = await storage.getAppointment(apptId);
        if (!existing) return JSON.stringify({ error: `Appointment ${apptId} not found.` });
        if (existing.practiceId !== practiceId) return JSON.stringify({ error: 'Appointment not found in this practice.' });
        if (existing.status === 'cancelled') {
          return JSON.stringify({ success: true, alreadyCancelled: true, message: `Appointment ${apptId} was already cancelled.` });
        }
        const notes = (args.notes as string) || undefined;
        // Routes the no-show through the same cancellation path used by cancel_appointment so the
        // no-show report (which filters by cancellationReason) picks it up.
        const cancelled = await storage.cancelAppointment(apptId, 'no-show', notes, userId);
        return JSON.stringify({
          success: true,
          appointment: { id: cancelled.id, status: cancelled.status },
          message: `Appointment ${apptId} marked as no-show.`,
        });
      }

      case 'get_appointments': {
        // List existing appointments over a date range, optionally filtered
        // to a single patient. This is the tool Blanche needs whenever the
        // user references an existing appointment by description rather
        // than ID — until now, the prompts and tool-result hints told her
        // to "call get_appointments" but the tool did not exist, so she
        // either invented a behavior or fell back to asking the user.
        // "Today" in the practice timezone — the UTC calendar day is already
        // tomorrow during an Eastern evening.
        const todayIso = zonedDateString(new Date(), getBusinessTimeZone());
        const rawStart = typeof args.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.startDate as string)
          ? (args.startDate as string)
          : todayIso;
        const rawEnd = typeof args.endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.endDate as string)
          ? (args.endDate as string)
          : rawStart;
        const start = zonedInstant(rawStart, '00:00:00');
        const end = zonedInstant(rawEnd, '23:59:59');
        const includeCancelled = args.includeCancelled === true;
        const filterPatientId = typeof args.patientId === 'number' ? args.patientId : null;

        const appts = await storage.getAppointmentsByDateRange(practiceId, start, end);
        const allPatients = await storage.getPatients(practiceId);
        const patientById = new Map(allPatients.map((p) => [p.id, p]));

        const out = appts
          .filter((a) => includeCancelled || a.status !== 'cancelled')
          .filter((a) => filterPatientId == null || a.patientId === filterPatientId)
          .map((a) => {
            const p = a.patientId ? patientById.get(a.patientId) : null;
            return {
              appointmentId: a.id,
              patientId: a.patientId,
              patientName: p ? `${p.firstName} ${p.lastName}` : null,
              patientDateOfBirth: p?.dateOfBirth ?? null,
              startTime: new Date(a.startTime as unknown as string).toISOString(),
              endTime: a.endTime ? new Date(a.endTime as unknown as string).toISOString() : null,
              title: (a as any).title ?? null,
              status: a.status,
            };
          })
          .sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());

        return JSON.stringify({
          appointments: out,
          dateRange: { startDate: rawStart, endDate: rawEnd },
          totalReturned: out.length,
        });
      }

      case 'suggest_appointment_slot': {
        const duration = Math.max(15, (args.durationMinutes as number) || 60);
        const daysAhead = Math.min(30, Math.max(1, (args.daysAhead as number) || 7));
        const startHour = Math.min(23, Math.max(0, (args.startHour as number) ?? 9));
        const endHour = Math.min(23, Math.max(startHour + 1, (args.endHour as number) ?? 17));

        const now = new Date();
        const rangeStart = new Date(now);
        const rangeEnd = new Date(now.getTime() + daysAhead * 24 * 60 * 60 * 1000);
        const existingAppts = await storage.getAppointmentsByDateRange(practiceId, rangeStart, rangeEnd);

        // Treat any non-cancelled appointment as a conflict.
        const busy: Array<{ start: number; end: number }> = existingAppts
          .filter((a: any) => a.status !== 'cancelled')
          .map((a: any) => ({
            start: new Date(a.startTime).getTime(),
            end: new Date(a.endTime).getTime(),
          }));

        const overlaps = (s: number, e: number) => busy.some(b => s < b.end && e > b.start);

        const suggestions: Array<{ date: string; time: string; iso: string }> = [];
        const slotMs = duration * 60000;

        for (let d = 0; d < daysAhead && suggestions.length < 5; d++) {
          const day = new Date(now);
          day.setDate(day.getDate() + d);
          day.setHours(0, 0, 0, 0);

          for (let hour = startHour; hour <= endHour - Math.ceil(duration / 60) && suggestions.length < 5; hour++) {
            for (const minute of [0, 30]) {
              const slotStart = new Date(day);
              slotStart.setHours(hour, minute, 0, 0);
              if (slotStart.getTime() < now.getTime() + 30 * 60000) continue; // at least 30 min in future
              const slotEnd = new Date(slotStart.getTime() + slotMs);
              if (slotEnd.getHours() > endHour || (slotEnd.getHours() === endHour && slotEnd.getMinutes() > 0)) continue;
              if (overlaps(slotStart.getTime(), slotEnd.getTime())) continue;

              const yyyy = slotStart.getFullYear();
              const mm = String(slotStart.getMonth() + 1).padStart(2, '0');
              const dd = String(slotStart.getDate()).padStart(2, '0');
              const hh = String(slotStart.getHours()).padStart(2, '0');
              const mi = String(slotStart.getMinutes()).padStart(2, '0');
              suggestions.push({
                date: `${yyyy}-${mm}-${dd}`,
                time: `${hh}:${mi}`,
                iso: slotStart.toISOString(),
              });
              if (suggestions.length >= 5) break;
            }
          }
        }

        return JSON.stringify({
          success: true,
          durationMinutes: duration,
          searchedDays: daysAhead,
          businessHours: `${startHour}:00 - ${endHour}:00`,
          suggestions,
          message: suggestions.length
            ? `Found ${suggestions.length} open slot(s) over the next ${daysAhead} day(s).`
            : `No open slots found in the next ${daysAhead} day(s) within ${startHour}:00-${endHour}:00.`,
        });
      }

      case 'update_notification_template': {
        // P0.5 — practice-customizable notification templates.
        // Allowlist validated here; mirrors the HTTP route guard.
        const ALLOWED_TYPES = new Set(['appointment_reminder', 'appointment_confirmation', 'appointment_cancellation']);
        const ALLOWED_CHANNELS = new Set(['email', 'sms']);
        const notificationType = args.notificationType as string;
        const channel = args.channel as string;
        const body = args.body as string;
        if (!ALLOWED_TYPES.has(notificationType)) {
          return JSON.stringify({ error: `notificationType must be one of: ${Array.from(ALLOWED_TYPES).join(', ')}` });
        }
        if (!ALLOWED_CHANNELS.has(channel)) {
          return JSON.stringify({ error: `channel must be one of: ${Array.from(ALLOWED_CHANNELS).join(', ')}` });
        }
        if (typeof body !== 'string' || !body.trim()) {
          return JSON.stringify({ error: 'body is required' });
        }
        const upserted = await storage.upsertNotificationTemplate({
          practiceId,
          notificationType,
          channel,
          subject: channel === 'email' ? (args.subject as string | undefined) ?? null : null,
          body,
          isActive: args.isActive !== false,
        } as any);
        return JSON.stringify({
          success: true,
          template: {
            id: upserted.id,
            notificationType: upserted.notificationType,
            channel: upserted.channel,
            isActive: upserted.isActive,
          },
          message: `Saved custom ${channel} template for ${notificationType}.`,
        });
      }

      case 'list_notification_templates': {
        const templates = await storage.getNotificationTemplates(practiceId);
        return JSON.stringify({
          count: templates.length,
          templates: templates.map((t) => ({
            id: t.id,
            notificationType: t.notificationType,
            channel: t.channel,
            subject: t.subject,
            body: t.body,
            isActive: t.isActive,
            updatedAt: t.updatedAt,
          })),
        });
      }

      case 'navigate_user': {
        const pageMap: Record<string, string> = {
          patients: '/patients',
          calendar: '/calendar',
          claims: '/claims',
          settings: '/settings',
          'soap-notes': '/soap-notes',
          analytics: '/analytics',
          'mcp-setup': '/mcp-setup',
          onboarding: '/onboarding',
        };
        const path = pageMap[args.page as string] || '/';
        return JSON.stringify({ action: 'navigate', path, label: `Go to ${args.page}` });
      }

      case 'submit_claim': {
        let patientId = args.patientId as number | undefined;

        // If name provided instead of ID, search for patient
        if (!patientId && args.patientName) {
          const patients = await storage.getPatients(practiceId);
          const match = patients.find((p: any) =>
            `${p.firstName} ${p.lastName}`.toLowerCase().includes((args.patientName as string).toLowerCase()),
          );
          if (!match) return JSON.stringify({ error: `Patient "${args.patientName}" not found. Please check the name or provide a patient ID.` });
          patientId = match.id;
        }

        if (!patientId) return JSON.stringify({ error: 'Please provide a patient name or ID.' });

        const patient = await storage.getPatient(patientId);
        if (!patient) return JSON.stringify({ error: 'Patient not found.' });
        const submitDemoBlock = rejectIfDemoData(patient, 'patient');
        if (submitDemoBlock) return submitDemoBlock;

        const cptCodes = args.cptCodes as string[];
        if (!cptCodes || cptCodes.length === 0) {
          return JSON.stringify({ error: 'At least one CPT code is required.' });
        }

        const serviceDate = args.serviceDate as string;
        if (!serviceDate) return JSON.stringify({ error: 'Service date is required (YYYY-MM-DD).' });

        // Calculate total amount: use provided amount or default based on units
        const units = (args.units as number) || cptCodes.length;
        const totalAmount = (args.totalAmount as number) || units * 75; // Default $75/unit if not specified

        // Generate a claim number
        const claimNumber = `CLM-${Date.now()}-${patientId}`;

        // Create the claim in draft status
        const claim = await storage.createClaim({
          practiceId,
          patientId,
          claimNumber,
          totalAmount: String(totalAmount),
          status: 'draft',
        });

        return JSON.stringify({
          success: true,
          claim: {
            id: claim.id,
            claimNumber: claim.claimNumber,
            patientName: `${patient.firstName} ${patient.lastName}`,
            serviceDate,
            cptCodes,
            diagnosisCode: (args.diagnosisCode as string) || 'Not specified',
            units,
            totalAmount: `$${totalAmount.toFixed(2)}`,
            status: 'draft',
          },
          message: `Claim ${claim.claimNumber} created for ${patient.firstName} ${patient.lastName}. The claim is in draft status — please review it in the Claims page and submit when ready. [Action: View Claims]`,
        });
      }

      case 'report_issue': {
        const { createSupportTicket } = await import('../services/supportTicketService');
        let reporterRole: string | undefined;
        try {
          if (userId) reporterRole = (await storage.getUser(userId))?.role ?? undefined;
        } catch { /* role is informational */ }
        const ticket = await createSupportTicket({
          practiceId,
          userId: userId ?? undefined,
          userRole: reporterRole,
          severity: typeof args.severity === 'string' ? args.severity : undefined,
          description: String(args.description ?? ''),
          source: 'blanche',
        });
        return JSON.stringify({
          ticketId: ticket.id,
          severity: ticket.severity,
          message: 'Ticket filed and the team notified. Give the user the ticket number.',
        });
      }
      case 'search_help': {
        const { searchHelp } = await import('../services/supportAssistService');
        return JSON.stringify(searchHelp(typeof args.query === 'string' ? args.query : ''));
      }

      case 'get_my_support_tickets': {
        const { listUserTickets } = await import('../services/supportAssistService');
        let isAdmin = false;
        try {
          if (userId) isAdmin = (await storage.getUser(userId))?.role === 'admin';
        } catch { /* default to own-tickets-only visibility */ }
        const tickets = await listUserTickets({
          userId: userId ?? null,
          practiceId,
          isAdmin,
          status: typeof args.status === 'string' ? args.status : undefined,
        });
        return JSON.stringify({
          tickets,
          scope: isAdmin ? 'practice' : 'own',
          message: tickets.length === 0
            ? 'No tickets found. If the user reported something recently, it may have been filed under another account.'
            : 'Summarize status in plain language; share resolution notes when present.',
        });
      }

      case 'get_system_status': {
        const { getSystemStatus } = await import('../services/supportAssistService');
        return JSON.stringify(await getSystemStatus());
      }

      case 'list_cpt_codes': {
        // Read-only catalog lookup. Exists so Blanche can resolve a CPT
        // string to its database id instead of guessing an integer — a
        // wrong guess passes every downstream validity check and bills the
        // wrong procedure. The catalog is global, not practice-scoped.
        const search = ((args.search as string) || '').trim().toLowerCase();
        const category = ((args.therapyCategory as string) || '').trim().toUpperCase();
        const all = await storage.getCptCodes();
        const matches = (all as any[])
          .filter((c) => c.isActive !== false)
          .filter((c) => (category ? (c.therapyCategory || '').toUpperCase() === category : true))
          .filter((c) =>
            search
              ? String(c.code).toLowerCase().includes(search) ||
                String(c.description || '').toLowerCase().includes(search)
              : true,
          )
          .map((c) => ({
            cptCodeId: c.id,
            code: c.code,
            description: c.description,
            therapyCategory: c.therapyCategory || null,
            baseRate: c.baseRate,
          }));
        return JSON.stringify({
          count: matches.length,
          codes: matches,
          note: matches.length === 0
            ? 'No CPT code in the catalog matches. Do NOT substitute a similar code — tell the user the code is missing from their catalog so an admin can add it.'
            : 'Pass BOTH cptCodeId and cptCode to add_claim_line_item. The therapist decides which code is correct for the service performed.',
        });
      }

      case 'add_claim_line_item': {
        // Mirror of POST /api/claims/:id/line-items. Looks up the claim
        // first to tenant-guard (claims have practiceId directly), then
        // resolves the CPT code's base rate and creates the line item.
        // Recomputes the claim total from all line items afterward so
        // billing totals stay correct.
        const claimId = args.claimId as number;
        const cptCodeId = args.cptCodeId as number;
        if (!Number.isFinite(claimId)) {
          return JSON.stringify({ error: 'claimId is required and must be a number.' });
        }
        if (!Number.isFinite(cptCodeId)) {
          return JSON.stringify({ error: 'cptCodeId is required and must be a number. If you only have the CPT string (e.g., "97530"), look it up first.' });
        }
        const claim = await storage.getClaim(claimId);
        if (!claim) return JSON.stringify({ error: `Claim ${claimId} not found.` });
        if (claim.practiceId !== practiceId) {
          return JSON.stringify({ error: 'Claim is not in this practice.' });
        }
        if (claim.status && claim.status !== 'draft') {
          return JSON.stringify({
            error: `Cannot add line items to a claim in status "${claim.status}". Only draft claims accept new line items. If this claim was denied and needs correction, the right path is to draft a corrected claim, not edit the submitted one.`,
          });
        }
        const cptCodes = await storage.getCptCodes();
        const cptCode = cptCodes.find((c: any) => c.id === cptCodeId);
        if (!cptCode) return JSON.stringify({ error: `CPT code id ${cptCodeId} not found in catalog.` });

        // Cross-check: cptCodeId is an opaque database key, so a wrong id is
        // indistinguishable from a right one — it resolves to a real code and
        // bills a real (wrong) procedure. If the caller stated which code it
        // means to bill, it must match the row that id resolves to.
        const intendedCode = ((args.cptCode as string) || '').trim();
        if (intendedCode && intendedCode !== String((cptCode as any).code)) {
          return JSON.stringify({
            error: `Refusing to add: cptCodeId ${cptCodeId} is CPT ${(cptCode as any).code} ("${(cptCode as any).description}"), but you said you were billing ${intendedCode}. Call list_cpt_codes to get the correct id for ${intendedCode} — do not guess.`,
          });
        }

        // Price from this practice's fee schedule; the catalog figure is a
        // shared platform suggestion and must never reach a claim.
        const practiceRate = await storage.resolvePracticeCptRate(practiceId, cptCodeId);
        if (practiceRate === null) {
          return JSON.stringify({
            error: `No charge is set for CPT ${(cptCode as any).code} in this practice's fee schedule, so it cannot be billed yet. Tell the user to set it under Insurance Rates → Your Charges. Do not invent an amount.`,
          });
        }

        const rate = parseFloat(practiceRate);
        const lineUnits = (args.units as number) || 1;
        const amount = (rate * lineUnits).toFixed(2);
        const lineItem = await storage.createClaimLineItem({
          claimId,
          cptCodeId,
          icd10CodeId: (args.icd10CodeId as number) || null,
          units: lineUnits,
          rate: rate.toFixed(2),
          amount,
          dateOfService: (args.dateOfService as string) || new Date().toISOString().split('T')[0],
          modifier: (args.modifier as string) || null,
          notes: (args.notes as string) || null,
        } as any);
        // Recompute claim total from all line items (matches HTTP route).
        const allLineItems = await storage.getClaimLineItems(claimId);
        const newTotal = allLineItems.reduce(
          (sum: number, item: any) => sum + parseFloat(item.amount || '0'),
          0,
        );
        await storage.updateClaim(claimId, { totalAmount: newTotal.toFixed(2) } as any);
        return JSON.stringify({
          success: true,
          lineItem: {
            id: lineItem.id,
            cptCode: (cptCode as any).code,
            units: lineUnits,
            rate: rate.toFixed(2),
            amount,
          },
          claim: {
            id: claimId,
            newTotalAmount: newTotal.toFixed(2),
            lineItemCount: allLineItems.length,
          },
          message: `Added ${(cptCode as any).code} (${lineUnits} unit${lineUnits === 1 ? '' : 's'}, $${amount}) to claim ${claimId}. Claim total now $${newTotal.toFixed(2)}.`,
        });
      }

      case 'get_claim_line_items': {
        // Read-only. Exists so a line can be identified by id before it is
        // changed — the same reason list_cpt_codes exists. A claim can carry
        // the same CPT on two lines, so the code alone is not an identifier.
        const claimId = args.claimId as number;
        if (!Number.isFinite(claimId)) {
          return JSON.stringify({ error: 'claimId is required and must be a number.' });
        }
        const claim = await storage.getClaim(claimId);
        if (!claim) return JSON.stringify({ error: `Claim ${claimId} not found.` });
        if (claim.practiceId !== practiceId) {
          return JSON.stringify({ error: 'Claim is not in this practice.' });
        }
        const items = await storage.getClaimLineItems(claimId);
        const cptCatalog = await storage.getCptCodes();
        return JSON.stringify({
          claimId,
          claimNumber: claim.claimNumber,
          status: claim.status,
          editable: (claim.status || '').toLowerCase() === 'draft',
          totalAmount: claim.totalAmount,
          lineItems: (items || []).map((li: any) => {
            const cpt = cptCatalog.find((c: any) => c.id === li.cptCodeId);
            const offSchedule =
              li.standardRate &&
              parseFloat(li.standardRate).toFixed(2) !== parseFloat(li.rate || '0').toFixed(2);
            return {
              lineItemId: li.id,
              cptCode: cpt?.code ?? null,
              description: cpt?.description ?? null,
              units: li.units,
              rate: li.rate,
              amount: li.amount,
              modifier: li.modifier,
              dateOfService: li.dateOfService,
              billedOffFeeSchedule: !!offSchedule,
              standardRate: li.standardRate ?? null,
              rateOverrideReason: li.rateOverrideReason ?? null,
            };
          }),
          note: 'Pass BOTH lineItemId and cptCode to update_claim_line_item / delete_claim_line_item.',
        });
      }

      case 'update_claim_line_item':
      case 'delete_claim_line_item': {
        const claimId = args.claimId as number;
        const lineItemId = args.lineItemId as number;
        const isDelete = toolName === 'delete_claim_line_item';
        if (!Number.isFinite(claimId) || !Number.isFinite(lineItemId)) {
          return JSON.stringify({
            error: 'claimId and lineItemId are both required numbers. Call get_claim_line_items to find the lineItemId — do not guess it.',
          });
        }
        const claim = await storage.getClaim(claimId);
        if (!claim) return JSON.stringify({ error: `Claim ${claimId} not found.` });
        if (claim.practiceId !== practiceId) {
          return JSON.stringify({ error: 'Claim is not in this practice.' });
        }
        if (claim.status && claim.status !== 'draft') {
          return JSON.stringify({
            error: `Cannot change line items on a claim in status "${claim.status}". Only draft claims are editable. A submitted claim that needs correcting requires a corrected claim, not a silent amendment.`,
          });
        }
        const lineItem = await storage.getClaimLineItem(lineItemId);
        if (!lineItem || lineItem.claimId !== claimId) {
          return JSON.stringify({ error: `Line item ${lineItemId} is not on claim ${claimId}.` });
        }

        // Cross-check: lineItemId is an opaque key, so a wrong one points at a
        // real line and silently edits or deletes the wrong procedure.
        const catalog = await storage.getCptCodes();
        const lineCpt = catalog.find((c: any) => c.id === lineItem.cptCodeId);
        const intendedCode = ((args.cptCode as string) || '').trim();
        if (intendedCode && lineCpt && intendedCode !== String((lineCpt as any).code)) {
          return JSON.stringify({
            error: `Refusing: line item ${lineItemId} is CPT ${(lineCpt as any).code}, but you said ${intendedCode}. Call get_claim_line_items to find the right line — do not guess.`,
          });
        }

        if (isDelete) {
          await storage.deleteClaimLineItem(lineItemId);
          const newTotal = await storage.recalculateClaimTotal(claimId);
          return JSON.stringify({
            success: true,
            removed: { lineItemId, cptCode: (lineCpt as any)?.code ?? null, amount: lineItem.amount },
            claim: { id: claimId, newTotalAmount: newTotal },
            message: `Removed ${(lineCpt as any)?.code ?? 'the line'} from claim ${claimId}. Claim total now $${newTotal}.`,
          });
        }

        const patch: Record<string, any> = {};
        if (args.units !== undefined) {
          const units = Number(args.units);
          if (!Number.isInteger(units) || units < 1 || units > 999) {
            return JSON.stringify({ error: 'Units must be a whole number between 1 and 999.' });
          }
          patch.units = units;
        }
        if (args.rate !== undefined) {
          if (args.rate === null) {
            const standard =
              lineItem.standardRate ??
              (await storage.resolvePracticeCptRate(practiceId, lineItem.cptCodeId));
            if (standard === null) {
              return JSON.stringify({
                error: 'No charge is set for this code, so there is no fee-schedule rate to revert to.',
              });
            }
            patch.rate = standard;
            patch.rateOverrideReason = null;
          } else {
            const rate = Number(args.rate);
            if (!Number.isFinite(rate) || rate < 0 || rate > 100000) {
              return JSON.stringify({ error: 'Rate must be a number between 0 and 100000.' });
            }
            patch.rate = rate.toFixed(2);
            if (args.rateOverrideReason !== undefined) {
              patch.rateOverrideReason = (args.rateOverrideReason as string) || null;
            }
          }
        } else if (args.rateOverrideReason !== undefined) {
          patch.rateOverrideReason = (args.rateOverrideReason as string) || null;
        }
        if (args.modifier !== undefined) patch.modifier = (args.modifier as string) || null;
        if (args.icd10CodeId !== undefined) patch.icd10CodeId = (args.icd10CodeId as number) || null;
        if (args.dateOfService !== undefined) patch.dateOfService = (args.dateOfService as string) || null;

        if (Object.keys(patch).length === 0) {
          return JSON.stringify({ error: 'Nothing to change — specify units, rate, modifier, diagnosis, or date.' });
        }

        const updated = await storage.updateClaimLineItem(lineItemId, patch);
        const newTotal = await storage.recalculateClaimTotal(claimId);
        return JSON.stringify({
          success: true,
          lineItem: {
            lineItemId,
            cptCode: (lineCpt as any)?.code ?? null,
            units: updated?.units,
            rate: updated?.rate,
            amount: updated?.amount,
            modifier: updated?.modifier,
          },
          claim: { id: claimId, newTotalAmount: newTotal },
          message: `Updated ${(lineCpt as any)?.code ?? 'line item'} on claim ${claimId}. Line is now $${updated?.amount}; claim total $${newTotal}.`,
        });
      }

      case 'check_eligibility': {
        let patientId = args.patientId as number | undefined;

        // If name provided, search for patient
        if (!patientId && args.patientName) {
          const patients = await storage.getPatients(practiceId);
          const match = patients.find((p: any) =>
            `${p.firstName} ${p.lastName}`.toLowerCase().includes((args.patientName as string).toLowerCase()),
          );
          if (!match) return JSON.stringify({ error: `Patient "${args.patientName}" not found` });
          patientId = match.id;
        }

        if (!patientId) return JSON.stringify({ error: 'Please provide a patient name or ID' });

        const patient = await storage.getPatient(patientId);
        if (!patient) return JSON.stringify({ error: 'Patient not found' });

        const practice = await storage.getPractice(practiceId);

        // Resolve payer ID via the unified practice payer map (cache → crosswalk
        // → static map → live Stedi search) instead of the old
        // `PAYER_IDS[name] || insuranceId || '60054'` which fell back to Aetna.
        const { checkEligibility } = await import('../services/stediService');
        const { resolvePracticePayer } = await import('../services/payerMappingService');
        const routed = await resolvePracticePayer(practiceId, patient.insuranceProvider || '');
        if (!routed.stediPayerId) {
          return JSON.stringify({
            error: `Could not match payer "${patient.insuranceProvider || 'Unknown'}" to a Stedi payer ID. Use search_payer to find the right ID, or add it in Provider Profile.`,
          });
        }
        const payerId = routed.stediPayerId;

        const result = await checkEligibility({
          payer: { id: payerId, name: patient.insuranceProvider || 'Unknown' },
          provider: {
            npi: practice?.npi || '',
            organizationName: practice?.name || undefined,
          },
          subscriber: {
            memberId: patient.insuranceId || patient.policyNumber || '',
            firstName: patient.firstName,
            lastName: patient.lastName,
            dateOfBirth: patient.dateOfBirth || '',
          },
          // serviceTypeCodes omitted — resolved from practice.specialty by stediService.checkEligibility
        }, practiceId);

        return JSON.stringify({
          patient: `${patient.firstName} ${patient.lastName}`,
          insurance: patient.insuranceProvider,
          status: result.status,
          planName: result.planName,
          groupNumber: result.groupNumber,
          effectiveDate: result.effectiveDate,
          copay: result.copay,
          deductible: result.deductible,
          outOfPocketMax: result.outOfPocketMax,
          coinsurance: result.coinsurance,
          coverageActive: result.status === 'active',
          errors: result.errors,
        });
      }

      case 'search_payer': {
        const query = ((args.query as string) || '').trim();
        if (!query) {
          return JSON.stringify({ error: 'Please provide a payer name, ID, or alias to search.' });
        }
        const { searchPayers } = await import('../services/stediService');
        const results = await searchPayers(query, {
          pageSize: args.limit as number | undefined,
          practiceId,
        });
        if (results.length === 0) {
          return JSON.stringify({
            query,
            count: 0,
            payers: [],
            message: `No payers matched "${query}". Try a shorter or differently spelled name (fuzzy matching is supported).`,
          });
        }
        const payers = results.map((p) => ({
          payerId: p.payerId,
          name: p.displayName,
          operatingStates: p.operatingStates,
          coverageTypes: p.coverageTypes,
          aliases: p.aliases,
          eligibilityCheck: p.transactionSupport.eligibilityCheck ?? 'UNKNOWN',
          professionalClaims: p.transactionSupport.professionalClaimSubmission ?? 'UNKNOWN',
          claimStatus: p.transactionSupport.claimStatus ?? 'UNKNOWN',
          eraPayment: p.transactionSupport.claimPayment ?? 'UNKNOWN',
        }));
        const top = payers[0];
        return JSON.stringify({
          query,
          count: payers.length,
          payers,
          message:
            `Top match: ${top.name} — payer ID ${top.payerId}. ` +
            `Eligibility ${top.eligibilityCheck}, professional claims ${top.professionalClaims}, ERA ${top.eraPayment}.` +
            (payers.length > 1
              ? ` ${payers.length - 1} other related payer(s) returned — confirm the patient's exact plan (Medicaid/Senior plans often have different IDs).`
              : ''),
        });
      }

      case 'verify_benefits': {
        let patientId = args.patientId as number | undefined;

        // If name provided, search for patient
        if (!patientId && args.patientName) {
          const patients = await storage.getPatients(practiceId);
          const match = patients.find((p: any) =>
            `${p.firstName} ${p.lastName}`.toLowerCase().includes((args.patientName as string).toLowerCase()),
          );
          if (!match) return JSON.stringify({ error: `Patient "${args.patientName}" not found` });
          patientId = match.id;
        }

        if (!patientId) return JSON.stringify({ error: 'Please provide a patient name or ID' });

        const patient = await storage.getPatient(patientId);
        if (!patient) return JSON.stringify({ error: 'Patient not found' });

        const { getDetailedBenefits } = await import('../services/stediService');
        const benefits = await getDetailedBenefits(patientId, practiceId);

        // Build a human-readable summary
        const lines: string[] = [];
        lines.push(`Benefits Verification for ${patient.firstName} ${patient.lastName}`);
        lines.push(`Insurance: ${patient.insuranceProvider || 'Unknown'}`);
        lines.push(`Plan Status: ${benefits.planStatus.toUpperCase()}`);
        if (benefits.planName) lines.push(`Plan: ${benefits.planName}`);
        if (benefits.planType) lines.push(`Plan Type: ${benefits.planType}`);
        if (benefits.effectiveDate) lines.push(`Effective: ${benefits.effectiveDate}`);
        if (benefits.terminationDate) lines.push(`Terminates: ${benefits.terminationDate}`);

        lines.push('');
        lines.push('--- Financial Summary ---');
        if (benefits.copay != null) lines.push(`Copay: $${benefits.copay}`);
        if (benefits.coinsurance != null) lines.push(`Coinsurance: ${benefits.coinsurance}%`);
        if (benefits.deductible?.individual) {
          const met = benefits.deductible.individualMet || 0;
          lines.push(`Individual Deductible: $${met} / $${benefits.deductible.individual} met`);
        }
        if (benefits.deductible?.family) {
          const met = benefits.deductible.familyMet || 0;
          lines.push(`Family Deductible: $${met} / $${benefits.deductible.family} met`);
        }
        if (benefits.outOfPocketMax?.individual) {
          const met = benefits.outOfPocketMax.individualMet || 0;
          lines.push(`Individual OOP Max: $${met} / $${benefits.outOfPocketMax.individual} met`);
        }
        if (benefits.outOfPocketMax?.family) {
          const met = benefits.outOfPocketMax.familyMet || 0;
          lines.push(`Family OOP Max: $${met} / $${benefits.outOfPocketMax.family} met`);
        }

        if (benefits.therapyVisits) {
          lines.push('');
          lines.push('--- Therapy Visit Limits ---');
          const visitTypes: Array<{ key: string; label: string }> = [
            { key: 'ot', label: 'Occupational Therapy (OT)' },
            { key: 'pt', label: 'Physical Therapy (PT)' },
            { key: 'st', label: 'Speech Therapy (ST)' },
            { key: 'mentalHealth', label: 'Mental Health' },
            { key: 'combined', label: 'Combined Therapy' },
          ];
          for (const { key, label } of visitTypes) {
            const visits = (benefits.therapyVisits as any)[key];
            if (visits?.allowed) {
              const used = visits.used || 0;
              const remaining = visits.remaining ?? (visits.allowed - used);
              lines.push(`${label}: ${used} used / ${visits.allowed} allowed (${remaining} remaining)`);
            }
          }
        }

        lines.push('');
        lines.push(`Prior Authorization Required: ${benefits.authRequired ? 'YES' : 'No'}`);
        if (benefits.authNotes) lines.push(`Auth Notes: ${benefits.authNotes}`);

        if (benefits.errors && benefits.errors.length > 0) {
          lines.push('');
          lines.push('Errors: ' + benefits.errors.join('; '));
        }

        // Also store the check
        try {
          await storage.createEligibilityCheck({
            patientId,
            practiceId,
            insuranceId: null,
            status: benefits.planStatus,
            coverageType: benefits.planType || null,
            effectiveDate: benefits.effectiveDate || null,
            terminationDate: benefits.terminationDate || null,
            copay: benefits.copay?.toString() || null,
            deductible: benefits.deductible?.individual?.toString() || null,
            deductibleMet: benefits.deductible?.individualMet?.toString() || null,
            outOfPocketMax: benefits.outOfPocketMax?.individual?.toString() || null,
            outOfPocketMet: benefits.outOfPocketMax?.individualMet?.toString() || null,
            coinsurance: benefits.coinsurance != null ? Math.round(benefits.coinsurance) : null,
            visitsAllowed: benefits.therapyVisits?.combined?.allowed || benefits.therapyVisits?.ot?.allowed || null,
            visitsUsed: benefits.therapyVisits?.combined?.used || benefits.therapyVisits?.ot?.used || null,
            authRequired: benefits.authRequired,
            rawResponse: benefits,
            benefitsDetail: benefits,
          });
        } catch (storeErr) {
          // Non-fatal: log but don't fail
          logger.warn('Failed to store benefits verification result', {
            patientId,
            error: storeErr instanceof Error ? storeErr.message : String(storeErr),
          });
        }

        return JSON.stringify({
          summary: lines.join('\n'),
          benefits,
        });
      }

      case 'report_issue':
      return `File a support ticket (${args.severity ?? 'normal'}): ${String(args.description ?? '').slice(0, 80)}`;
    case 'get_prior_session_notes': {
        // Pre-charting read tool. Tenant guard happens in the storage
        // helper itself (joins through treatment_session.practiceId).
        // We still double-check the patient is in this practice so the
        // model can't probe for the existence of out-of-practice patient
        // ids via a "no notes found" response.
        const patientId = args.patientId as number;
        if (!Number.isFinite(patientId)) {
          return JSON.stringify({ error: 'patientId is required and must be a number.' });
        }
        const patient = await storage.getPatient(patientId);
        if (!patient) return JSON.stringify({ error: `Patient ${patientId} not found.` });
        if (patient.practiceId !== practiceId) {
          return JSON.stringify({ error: 'Patient is not in this practice.' });
        }
        const limit = typeof args.limit === 'number' ? args.limit : 5;
        const notes = await storage.getRecentSoapNotesForPatient(patientId, practiceId, limit);
        // Trim to a Blanche-friendly summary — full encrypted notes would
        // blow context. Each section gets the first 600 chars (enough for
        // pre-charting reference, not enough to ship a whole note back).
        const trim = (s: any) => (typeof s === 'string' && s.length > 600 ? `${s.slice(0, 600)}…` : s);
        const summary = notes.map((n: any) => ({
          noteId: n.id,
          sessionId: n.sessionId,
          createdAt: n.createdAt,
          signedAt: n.therapistSignedAt,
          signedBy: n.therapistSignedName,
          subjective: trim(n.subjective),
          objective: trim(n.objective),
          assessment: trim(n.assessment),
          plan: trim(n.plan),
          interventions: n.interventions,
          location: n.location,
        }));
        return JSON.stringify({
          patient: { id: patient.id, name: `${patient.firstName} ${patient.lastName}` },
          noteCount: summary.length,
          notes: summary,
          message: summary.length === 0
            ? `No prior SOAP notes on file for ${patient.firstName} ${patient.lastName}.`
            : `Found ${summary.length} prior session note${summary.length === 1 ? '' : 's'} for ${patient.firstName} ${patient.lastName}.`,
        });
      }

      case 'generate_soap_note': {
        let patientId = args.patientId as number | undefined;

        // If name provided instead of ID, search for patient
        if (!patientId && args.patientName) {
          const patients = await storage.getPatients(practiceId);
          const searchName = (args.patientName as string).toLowerCase();
          const match = patients.find((p) =>
            `${p.firstName} ${p.lastName}`.toLowerCase().includes(searchName),
          );
          if (!match) return JSON.stringify({ error: `Patient "${args.patientName}" not found. Please provide a valid patient name or ID.` });
          patientId = match.id;
        }

        if (!patientId) return JSON.stringify({ error: 'Please provide a patient name or ID to generate a SOAP note.' });

        const soapPatient = await storage.getPatient(patientId);
        // Tenant isolation: a raw patientId arg could reference another
        // practice's patient (the name-search path above is already scoped).
        if (!soapPatient || (soapPatient as any).practiceId !== practiceId) {
          return JSON.stringify({ error: 'Patient not found.' });
        }

        const activities = (args.activities as string[]) || [];
        if (activities.length === 0) return JSON.stringify({ error: 'Please provide at least one activity performed during the session.' });

        const soapDuration = (args.sessionDuration as number) || 60;
        // Do NOT default blank mood/planNextSteps to a plausible-sounding
        // phrase — same fabrication risk as server/routes/ai.ts: it tells
        // the model (and the mood-fabrication backstop) that real therapist
        // input was supplied when the chat conversation never mentioned it.
        // '' lets the service's own "not recorded, omit this detail" and
        // "no plan specified" handling apply, same as a blank form field.
        const soapMood = (args.mood as string) || '';
        const soapLocation = (args.location as string) || 'clinic';
        const soapPerformance = (args.performance as string) || 'fair';
        const soapAssistanceLevel = (args.assistanceLevel as string) || 'moderate assistance';
        const soapPlanNextSteps = (args.planNextSteps as string) || '';

        // Call the AI SOAP note + billing generation service
        const soapResult = await generateSoapNoteAndBilling({
          patientId,
          practiceId,
          activities,
          mood: soapMood,
          duration: soapDuration,
          location: soapLocation,
          assessment: {
            performance: soapPerformance,
            assistance: soapAssistanceLevel,
            strength: 'see assessment details',
            motorPlanning: 'see assessment details',
            sensoryRegulation: 'see assessment details',
          },
          planNextSteps: soapPlanNextSteps,
        });

        // Save the SOAP note to the database by creating a treatment session first
        let savedNoteId: number | null = null;
        try {
          // Get a default CPT code for the session record
          const cptCodes = await storage.getCptCodes();
          const defaultCptCode = cptCodes.length > 0 ? cptCodes[0] : null;

          if (defaultCptCode && userId) {
            const session = await storage.createTreatmentSession({
              practiceId,
              patientId,
              therapistId: userId,
              sessionDate: new Date().toISOString().split('T')[0],
              duration: soapDuration,
              cptCodeId: defaultCptCode.id,
              status: 'completed',
              dataSource: 'ai_extracted',
            });

            const savedNote = await storage.createSoapNote({
              sessionId: session.id,
              subjective: soapResult.subjective,
              objective: soapResult.objective,
              assessment: soapResult.assessment,
              plan: soapResult.plan,
              location: soapLocation,
              interventions: activities,
              aiSuggestedCptCodes: soapResult.cptCodes,
              therapistId: userId,
              dataSource: 'ai_extracted',
            });
            savedNoteId = savedNote.id;
          }
        } catch (saveError) {
          logger.error('Error saving AI-generated SOAP note', {
            error: saveError instanceof Error ? saveError.message : String(saveError),
          });
          // Continue - we still return the generated content even if save fails
        }

        return JSON.stringify({
          success: true,
          patient: `${soapPatient.firstName} ${soapPatient.lastName}`,
          savedNoteId,
          subjective: soapResult.subjective,
          objective: soapResult.objective,
          assessment: soapResult.assessment,
          plan: soapResult.plan,
          cptCodes: soapResult.cptCodes.map((c) => ({
            code: c.code,
            name: c.name,
            units: c.units,
            rationale: c.rationale,
          })),
          timeBlocks: soapResult.timeBlocks,
          totalReimbursement: soapResult.totalReimbursement,
          billingRationale: soapResult.billingRationale,
          disclaimer: 'All coding decisions must be reviewed and approved by the treating provider.',
        });
      }

      case 'sign_soap_note': {
        // Mirror of POST /api/soap-notes/:id/sign. Requires the authed
        // therapist to have a digital signature on file (set up via
        // Settings → Therapist Profile). Tenant-guards via the linked
        // treatment session's practiceId since soap_notes itself has
        // no practiceId column (FK chain: soap_note → treatment_session
        // → practice).
        const noteId = args.noteId as number;
        if (!Number.isFinite(noteId)) {
          return JSON.stringify({ error: 'noteId is required and must be a number.' });
        }
        if (!userId) {
          // Defensive: dispatcher signature allows undefined userId but
          // signing without an authenticated identity is meaningless.
          return JSON.stringify({ error: 'Cannot sign a SOAP note without an authenticated therapist.' });
        }
        // One decision for every signing path (utils/soapNoteSigning.ts): a
        // signed note is never signed again, and a note with a recorded
        // author is signed only by that author. `refusal` words each outcome
        // the same whether it was found before the attempt or reported by
        // the write itself (a request that lost a race).
        const refusal = (check: Exclude<SoapNoteSigningCheck, { outcome: 'signable' }> | { outcome: 'conflict' }) => {
          switch (check.outcome) {
            case 'missing':
              return JSON.stringify({ error: `SOAP note ${noteId} not found.` });
            case 'foreign':
              return JSON.stringify({ error: 'SOAP note is not in this practice.' });
            case 'already_signed':
              return JSON.stringify({
                success: true,
                alreadySigned: true,
                signedAt: check.signedAt,
                signedBy: check.signedBy,
                message: `SOAP note ${noteId} was already signed by ${check.signedBy} on ${check.signedAt}.`,
              });
            case 'not_author':
              return JSON.stringify({ error: "Only the therapist recorded as this note's author can sign it." });
            default:
              return JSON.stringify({ error: 'The note could not be signed — please retry.' });
          }
        };
        const check = checkSoapNoteSigning(await storage.getSoapNoteSigningState(noteId), practiceId, userId);
        if (check.outcome !== 'signable') return refusal(check);

        const therapist: any = await storage.getUser(userId);
        if (!therapist) return JSON.stringify({ error: 'Therapist account not found.' });
        if (!therapist.digitalSignature) {
          return JSON.stringify({
            error: 'No digital signature on file. Go to Settings → Therapist Profile and upload your signature before signing notes.',
          });
        }
        const result = await storage.signSoapNote(noteId, practiceId, {
          therapistId: userId,
          therapistSignature: therapist.digitalSignature,
          therapistSignedAt: new Date(),
          therapistSignedName: `${therapist.firstName ?? ''} ${therapist.lastName ?? ''}`.trim() || 'Unknown therapist',
          therapistCredentials: therapist.credentials || '',
          // Marker for audit trail — distinguishes Blanche-driven signing
          // from web-UI signing (which records the request IP).
          signatureIpAddress: 'blanche',
        });
        if (result.outcome !== 'signed') return refusal(result);
        const updated = result.note;
        return JSON.stringify({
          success: true,
          note: {
            id: updated.id,
            signedAt: (updated as any).therapistSignedAt,
            signedBy: (updated as any).therapistSignedName,
          },
          message: `SOAP note ${noteId} signed by ${(updated as any).therapistSignedName}. Note is now immutable.`,
        });
      }

      case 'review_denied_claims': {
        // Shared with the MCP surface — see server/services/denialReviewService.ts
        return JSON.stringify(await reviewDeniedClaims(practiceId));
      }

      case 'generate_appeal_letter': {
        const claimId = args.claimId as number;
        if (!claimId) return JSON.stringify({ error: 'Please provide a claim ID.' });

        const claim = await storage.getClaim(claimId);
        if (!claim) return JSON.stringify({ error: `Claim ${claimId} not found.` });
        if (claim.practiceId !== practiceId) return JSON.stringify({ error: 'Claim does not belong to this practice.' });

        // Get patient info
        let patientData = { firstName: 'Unknown', lastName: 'Patient', dateOfBirth: null as string | null, insuranceProvider: null as string | null, insuranceId: null as string | null };
        if (claim.patientId) {
          const patient = await storage.getPatient(claim.patientId);
          if (patient) {
            patientData = {
              firstName: patient.firstName,
              lastName: patient.lastName,
              dateOfBirth: patient.dateOfBirth,
              insuranceProvider: patient.insuranceProvider,
              insuranceId: patient.insuranceId || patient.policyNumber || null,
            };
          }
        }

        // Get practice info
        const practice = await storage.getPractice(practiceId);
        const practiceData = {
          name: practice?.name || 'Practice',
          npi: practice?.npi || null,
          address: practice?.address || null,
          phone: practice?.phone || null,
        };

        // Get line items with CPT/ICD codes
        const lineItems = await storage.getClaimLineItems(claimId);
        const lineItemDetails = await Promise.all(
          lineItems.map(async (li: any) => {
            let cptCode = null;
            let icd10Code = null;
            try {
              if (li.cptCodeId) {
                const codes = await storage.getCptCodes();
                cptCode = codes.find((c: any) => c.id === li.cptCodeId) || null;
              }
              if (li.icd10CodeId) {
                const codes = await storage.getIcd10Codes();
                icd10Code = codes.find((c: any) => c.id === li.icd10CodeId) || null;
              }
            } catch { /* non-blocking */ }
            return {
              cptCode: cptCode ? { code: cptCode.code, description: cptCode.description } : undefined,
              icd10Code: icd10Code ? { code: icd10Code.code, description: icd10Code.description } : undefined,
              units: li.units || 1,
              amount: li.amount || '0',
            };
          }),
        );

        const denialReason = claim.denialReason || 'Reason not specified';

        // Phase 0 / Workstream A + B enrichment: fetch parsed plan benefits
        // (from any uploaded SBC/SPD documents) and prior-paid-claim precedents
        // for this same payer + member + CPTs. Both feed into the appeal prompt
        // so Claude can cite the patient's actual plan language and prior
        // payments specifically. Best-effort — failures are non-fatal so the
        // appeal still generates without the enrichment.
        let parsedBenefits = null;
        let precedents = null;
        try {
          if (claim.patientId) {
            const { getPatientPlanBenefits } = await import('../storage/patients');
            parsedBenefits = await getPatientPlanBenefits(claim.patientId);
          }
        } catch (benefitsError) {
          logger.warn('Failed to fetch patient plan benefits for appeal — continuing without', {
            claimId,
            error: benefitsError instanceof Error ? benefitsError.message : String(benefitsError),
          });
        }
        try {
          const cptList = lineItemDetails
            .map((li) => li.cptCode?.code)
            .filter((c): c is string => typeof c === 'string' && c.length > 0);
          const firstDx = lineItemDetails.find((li) => li.icd10Code)?.icd10Code?.code;
          if (cptList.length > 0 && claim.patientId) {
            const { findPrecedentsForDeniedClaim } = await import('../services/claimPrecedentService');
            precedents = await findPrecedentsForDeniedClaim({
              practiceId,
              patientId: claim.patientId,
              insuranceId: claim.insuranceId ?? undefined,
              cptCodes: cptList,
              diagnosisCode: firstDx,
              daysBack: 365,
            });
          }
        } catch (precedentError) {
          logger.warn('Failed to fetch claim precedents for appeal — continuing without', {
            claimId,
            error: precedentError instanceof Error ? precedentError.message : String(precedentError),
          });
        }

        // Tier A #2 — fetch proven arguments from past won appeals for this
        // practice + payer + (eventually) denial category. Best-effort.
        let provenArguments: any[] | null = null;
        try {
          const { getProvenArgumentsForContext } = await import('../services/appealOutcomeLearningService');
          provenArguments = await getProvenArgumentsForContext({
            practiceId,
            payerName: patientData.insuranceProvider ?? null,
            // We don't yet know the denialCategory here (Claude assigns it
            // in the response). Could refine later by re-querying after a
            // first pass, but per-payer is already a strong filter.
          });
        } catch (provenError) {
          logger.warn('Failed to fetch proven appeal arguments — continuing without', {
            claimId,
            error: provenError instanceof Error ? provenError.message : String(provenError),
          });
        }

        // Try to use the Claude appeal service if available
        try {
          const { generateClaudeAppeal, isClaudeAppealAvailable } = await import('../services/claudeAppealService');
          if (isClaudeAppealAvailable()) {
            const appealResult = await generateClaudeAppeal({
              claim: {
                id: claim.id,
                claimNumber: claim.claimNumber,
                totalAmount: claim.totalAmount,
                denialReason: claim.denialReason,
                submittedAt: claim.submittedAt,
              },
              lineItems: lineItemDetails,
              patient: patientData,
              practice: practiceData,
              denialReason,
              parsedBenefits,
              precedents,
              provenArguments,
            });

            return JSON.stringify({
              claimId: claim.id,
              claimNumber: claim.claimNumber,
              patientName: `${patientData.firstName} ${patientData.lastName}`,
              denialReason,
              amount: `$${claim.totalAmount}`,
              appealLetter: appealResult.appealLetter,
              denialCategory: appealResult.denialCategory,
              successProbability: appealResult.successProbability,
              suggestedActions: appealResult.suggestedActions,
              keyArguments: appealResult.keyArguments,
              message: 'Appeal letter generated successfully. Review and customize before sending to the payer.',
            });
          }
        } catch (appealError) {
          logger.error('Failed to generate appeal via Claude service, returning claim details for manual drafting', {
            error: appealError instanceof Error ? appealError.message : String(appealError),
          });
        }

        // Fallback: return structured claim details so Blanche can write the appeal in her response
        return JSON.stringify({
          claimId: claim.id,
          claimNumber: claim.claimNumber,
          patientName: `${patientData.firstName} ${patientData.lastName}`,
          patientDOB: patientData.dateOfBirth,
          insuranceProvider: patientData.insuranceProvider,
          memberId: patientData.insuranceId,
          practiceName: practiceData.name,
          practiceNPI: practiceData.npi,
          practiceAddress: practiceData.address,
          practicePhone: practiceData.phone,
          denialReason,
          amount: `$${claim.totalAmount}`,
          serviceDate: claim.submittedAt || claim.createdAt,
          lineItems: lineItemDetails,
          message: 'I have the claim details. I will draft an appeal letter based on this information.',
        });
      }

      case 'suggest_claim_correction': {
        const corrClaimId = args.claimId as number;
        if (!corrClaimId) return JSON.stringify({ error: 'Please provide a claim ID.' });
        try {
          // Shared with the MCP surface — see server/services/denialReviewService.ts
          return JSON.stringify(await suggestClaimCorrection(practiceId, corrClaimId));
        } catch (err: any) {
          return JSON.stringify({ error: err?.message || 'Failed to suggest claim corrections.' });
        }
      }

      case 'batch_eligibility_check': {
        // Get appointments for the next 7 days
        const now = new Date();
        const sevenDaysFromNow = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
        const upcomingAppts = await storage.getAppointmentsByDateRange(practiceId, now, sevenDaysFromNow);

        // Get unique patient IDs from non-cancelled appointments
        const uniquePatientIds = Array.from(new Set(
          upcomingAppts
            .filter((a: any) => a.status !== 'cancelled' && a.patientId)
            .map((a: any) => a.patientId!)
        )) as number[];

        if (uniquePatientIds.length === 0) {
          return JSON.stringify({
            checked: 0,
            eligible: 0,
            ineligible: 0,
            errors: 0,
            results: [],
            message: 'No upcoming appointments found in the next 7 days.',
          });
        }

        const result = await runBulkEligibility(practiceId, uniquePatientIds);
        if ('error' in result) return JSON.stringify({ error: result.error });
        return JSON.stringify({
          ...result,
          message: `Checked ${result.checked} patient(s) with upcoming appointments. ${result.eligible} eligible, ${result.ineligible} ineligible, ${result.errors} error(s)/skipped.`,
        });
      }

      case 'bulk_eligibility_by_filter': {
        const startDateStr = typeof args.startDate === 'string' ? args.startDate : null;
        const endDateStr = typeof args.endDate === 'string' ? args.endDate : null;
        const payerNameFilter = typeof args.payerName === 'string' ? args.payerName.trim().toLowerCase() : '';
        const appointmentsOnly = args.appointmentsOnly === undefined ? true : Boolean(args.appointmentsOnly);

        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const start = startDateStr ? new Date(startDateStr + 'T00:00:00') : today;
        const defaultEnd = new Date(today.getTime() + 7 * 24 * 60 * 60 * 1000);
        const end = endDateStr ? new Date(endDateStr + 'T23:59:59') : defaultEnd;

        if (isNaN(start.getTime()) || isNaN(end.getTime())) {
          return JSON.stringify({ error: 'Invalid startDate or endDate. Use YYYY-MM-DD.' });
        }
        if (end.getTime() < start.getTime()) {
          return JSON.stringify({ error: 'endDate must be on or after startDate.' });
        }
        const rangeDays = Math.ceil((end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000));
        if (rangeDays > 60) {
          return JSON.stringify({ error: `Date range too large (${rangeDays} days). Maximum is 60 days.` });
        }

        let candidatePatientIds: number[] = [];
        // Cache of full patient records when we have them, so the payer filter
        // doesn't have to refetch.
        let candidateRecords: Map<number, any> | null = null;

        if (appointmentsOnly) {
          const appts = await storage.getAppointmentsByDateRange(practiceId, start, end);
          candidatePatientIds = Array.from(new Set(
            appts
              .filter((a: any) => a.status !== 'cancelled' && a.patientId)
              .map((a: any) => a.patientId as number)
          ));
        } else {
          // All active (non-deleted) patients for this practice — getPatients already scopes to practiceId
          const allPatients = await storage.getPatients(practiceId);
          candidatePatientIds = allPatients.map((p: any) => p.id as number);
          candidateRecords = new Map(allPatients.map((p: any) => [p.id, p]));
        }

        // Enforce the patient-count cap before doing any per-patient work.
        if (candidatePatientIds.length > 200) {
          return JSON.stringify({
            error: `Too many patients matched (${candidatePatientIds.length}). Maximum is 200 per call. Narrow the date range or payerName filter.`,
          });
        }

        // Apply payer filter if provided. Look up records in one batch when needed.
        let filteredIds = candidatePatientIds;
        if (payerNameFilter) {
          if (!candidateRecords) {
            candidateRecords = await storage.getPatientsByIds(candidatePatientIds);
          }
          filteredIds = candidatePatientIds.filter((pid: number) => {
            const pat = candidateRecords!.get(pid);
            if (!pat || pat.practiceId !== practiceId) return false;
            const provider = (pat.insuranceProvider || '').toLowerCase();
            return provider.includes(payerNameFilter);
          });
        }

        if (filteredIds.length === 0) {
          return JSON.stringify({
            checked: 0,
            eligible: 0,
            ineligible: 0,
            errors: 0,
            results: [],
            message: `No patients matched the filter (range ${start.toISOString().slice(0, 10)} to ${end.toISOString().slice(0, 10)}${payerNameFilter ? `, payer contains "${payerNameFilter}"` : ''}, appointmentsOnly=${appointmentsOnly}).`,
          });
        }

        const result = await runBulkEligibility(practiceId, filteredIds);
        if ('error' in result) return JSON.stringify({ error: result.error });
        return JSON.stringify({
          ...result,
          filters: {
            startDate: start.toISOString().slice(0, 10),
            endDate: end.toISOString().slice(0, 10),
            payerName: payerNameFilter || null,
            appointmentsOnly,
          },
          message: `Checked ${result.checked} patient(s). ${result.eligible} eligible, ${result.ineligible} ineligible, ${result.errors} error(s)/skipped.`,
        });
      }

      case 'review_underpayments': {
        const daysBack = Number(args.daysBack) || 90;
        // Shared with the MCP surface — see server/services/underpaymentReviewService.ts
        return JSON.stringify(await reviewUnderpayments(practiceId, daysBack));
      }

      case 'draft_underpayment_dispute': {
        const disputeClaimId = args.claimId as number;
        if (!disputeClaimId) return JSON.stringify({ error: 'Please provide a claim ID.' });
        try {
          // Shared with the MCP surface — see server/services/underpaymentReviewService.ts
          return JSON.stringify(await draftUnderpaymentDispute(practiceId, disputeClaimId));
        } catch (err: any) {
          return JSON.stringify({ error: err?.message || 'Failed to draft underpayment dispute.' });
        }
      }

      case 'send_practice_link': {
        const email = typeof args.email === 'string' ? args.email.trim() : '';
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return JSON.stringify({ error: 'A valid email address is required.' });
        }

        const linkPractice = await storage.getPractice(practiceId);
        if (!linkPractice) return JSON.stringify({ error: 'Practice not found.' });

        const slug = (linkPractice as any).bookingPageSlug;
        if (!slug) {
          return JSON.stringify({
            error:
              'This practice has no public booking page yet. Set a booking page link under ' +
              'Scheduling → Online Booking first, then I can send it.',
          });
        }

        const linkBaseUrl = appBaseUrlOr(() => `http://localhost:${process.env.PORT || 5000}`);
        const siteUrl = `${linkBaseUrl}/book/${slug}`;

        // The note is free text a staff member dictated. It goes to an address
        // that may not belong to a patient, so it must not carry PHI — cap it
        // and keep it plain rather than letting a diagnosis ride along.
        const note = typeof args.message === 'string' ? args.message.trim().slice(0, 300) : undefined;

        const { practiceLinkInvite } = await import('../services/emailTemplates');
        const { sendEmail: sendPublicLink } = await import('../services/emailService');
        const linkEmail = practiceLinkInvite({
          practiceName: linkPractice.name || 'Your Healthcare Provider',
          siteUrl,
          message: note,
        });

        const linkResult = await sendPublicLink({
          to: email,
          subject: linkEmail.subject,
          html: linkEmail.html,
          text: linkEmail.text,
          fromName: linkPractice.name || undefined,
        });

        if (!linkResult?.success) {
          return JSON.stringify({
            error: `Could not send the email${linkResult?.error ? `: ${linkResult.error}` : '.'}`,
          });
        }

        logger.info('Practice public link emailed', { practiceId, to: email, by: userId });

        return JSON.stringify({
          sent: true,
          to: email,
          siteUrl,
          note: 'Public page only — it contains no patient information. For an existing patient who needs portal access, use send_patient_portal_invite.',
        });
      }

      case 'send_patient_portal_invite': {
        let patientId = args.patientId as number | undefined;

        if (!patientId && args.patientName) {
          const allPatients = await storage.getPatients(practiceId);
          const match = allPatients.find((p: any) =>
            `${p.firstName} ${p.lastName}`.toLowerCase().includes((args.patientName as string).toLowerCase()),
          );
          if (!match) return JSON.stringify({ error: `Patient "${args.patientName}" not found.` });
          patientId = match.id;
        }

        if (!patientId) return JSON.stringify({ error: 'Please provide a patient name or ID.' });

        const patient = await storage.getPatient(patientId);
        if (!patient) return JSON.stringify({ error: 'Patient not found.' });
        if (patient.practiceId !== practiceId) return JSON.stringify({ error: 'Patient does not belong to your practice.' });
        const inviteDemoBlock = rejectIfDemoData(patient, 'patient');
        if (inviteDemoBlock) return inviteDemoBlock;
        if (!patient.email) return JSON.stringify({ error: `${patient.firstName} ${patient.lastName} has no email on file. Add an email before sending a portal invite.` });

        // Reuse existing portal-invite plumbing (see server/routes/patients.ts /:id/send-portal-link)
        let access = await storage.getPatientPortalAccess(patientId);
        if (!access) {
          access = await storage.createPatientPortalAccess(patientId, practiceId);
        }
        const magicLink = await storage.createMagicLink(patientId);

        const baseUrl = appBaseUrlOr(() => `http://localhost:${process.env.PORT || 5000}`);
        const portalUrl = `${baseUrl}/portal/login/${magicLink.token}`;

        const practice = await storage.getPractice(practiceId);
        const practiceName = practice?.name || 'Your Healthcare Provider';

        const { portalWelcome } = await import('../services/emailTemplates');
        const { sendEmail } = await import('../services/emailService');

        const { subject, html, text } = portalWelcome({
          patientName: patient.firstName,
          practiceName,
          portalUrl,
        });

        const emailResult = await sendEmail({
          to: patient.email,
          subject,
          html,
          text,
          fromName: practiceName,
        });

        if (!emailResult.success) {
          return JSON.stringify({
            error: `Portal link created but email failed: ${emailResult.error || 'unknown error'}`,
            portalUrl,
          });
        }

        return JSON.stringify({
          success: true,
          patient: `${patient.firstName} ${patient.lastName}`,
          email: patient.email,
          message: `Portal invitation sent to ${patient.email}.`,
        });
      }

      case 'start_telehealth_visit': {
        const appointmentId = args.appointmentId as number | undefined;
        if (!appointmentId) return JSON.stringify({ error: 'appointmentId is required.' });
        if (!userId) return JSON.stringify({ error: 'A signed-in user is required to start a video visit.' });
        try {
          const { prepareTelehealthVisit } = await import('../services/telehealthVisit');
          const visit = await prepareTelehealthVisit({
            appointmentId, practiceId, userId, markAsTelehealth: args.markAsTelehealth === true,
          });
          return JSON.stringify({
            success: true,
            ...visit,
            message: visit.action === 'rejoin'
              ? 'The visit is already in progress. Open the visit page to rejoin.'
              : 'The visit is ready. Open the visit page to start it; the family waits until you do.',
            ...(visit.testDataOnly ? { notice: 'No BAA is in place with the video provider yet. Use test data only.' } : {}),
          });
        } catch (e) {
          return JSON.stringify({ error: e instanceof Error ? e.message : 'Could not prepare the video visit.' });
        }
      }

      case 'send_appointment_reminder': {
        const appointmentId = args.appointmentId as number | undefined;
        if (!appointmentId) return JSON.stringify({ error: 'appointmentId is required.' });

        const appointment = await storage.getAppointment(appointmentId);
        if (!appointment) return JSON.stringify({ error: 'Appointment not found.' });
        if (appointment.practiceId !== practiceId) return JSON.stringify({ error: 'Appointment does not belong to your practice.' });
        const reminderApptDemoBlock = rejectIfDemoData(appointment, 'appointment');
        if (reminderApptDemoBlock) return reminderApptDemoBlock;
        if (!appointment.patientId) return JSON.stringify({ error: 'Appointment has no patient assigned.' });

        const patient = await storage.getPatient(appointment.patientId);
        if (!patient) return JSON.stringify({ error: 'Patient not found for this appointment.' });
        const reminderPatientDemoBlock = rejectIfDemoData(patient, 'patient');
        if (reminderPatientDemoBlock) return reminderPatientDemoBlock;

        const practice = await storage.getPractice(practiceId);
        const practiceName = practice?.name || 'Your Practice';

        const channel = ((args.channel as string) || 'both').toLowerCase();
        const wantEmail = channel === 'email' || channel === 'both';
        const wantSms = channel === 'sms' || channel === 'both';

        // Reuse existing reminder plumbing (see server/services/appointmentReminderService.ts)
        const { sendAppointmentReminderSMS, isSMSConfigured } = await import('../services/smsService');
        const { sendEmail } = await import('../services/emailService');
        const { appointmentReminder } = await import('../services/emailTemplates');
        const { isEmailConfigured } = await import('../email');
        const { reminderJoinUrl } = await import('../services/telehealthVisit');
        const joinUrl = await reminderJoinUrl(appointment);

        const startTime = new Date(appointment.startTime);
        const appointmentTime = startTime.toLocaleTimeString('en-US', {
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        });

        let emailSent = false;
        let smsSent = false;
        const errors: string[] = [];

        if (wantEmail && patient.email) {
          if (!isEmailConfigured()) {
            errors.push('Email not configured for this practice.');
          } else {
            const { subject, html, text } = appointmentReminder({
              patientName: patient.firstName,
              appointmentDate: startTime,
              appointmentTime,
              providerName: undefined,
              telehealthJoinUrl: joinUrl || undefined,
              practiceName,
              practiceAddress: practice?.address || undefined,
              practicePhone: practice?.phone || undefined,
            });
            const emailResult = await sendEmail({
              to: patient.email,
              subject,
              html,
              text,
              fromName: practiceName,
            });
            emailSent = emailResult.success;
            if (!emailResult.success) errors.push(`Email: ${emailResult.error || 'failed'}`);
          }
        }

        if (wantSms && patient.phone) {
          if (!isSMSConfigured()) {
            errors.push('SMS not configured for this practice.');
          } else {
            const smsResult = await sendAppointmentReminderSMS(
              patient.phone,
              patient.firstName,
              startTime,
              practiceName,
              practice?.phone || undefined,
              undefined,
              joinUrl,
            );
            smsSent = smsResult.success;
            if (!smsResult.success) errors.push(`SMS: ${smsResult.error || 'failed'}`);
          }
        }

        if (!emailSent && !smsSent) {
          return JSON.stringify({
            error: `Could not send reminder. ${errors.length ? errors.join(' ') : 'Patient has no email or phone on file for the requested channel.'}`,
          });
        }

        if (emailSent || smsSent) {
          try {
            await storage.updateAppointment(appointmentId, { reminderSent: true });
          } catch {
            // non-fatal
          }
        }

        return JSON.stringify({
          success: true,
          appointmentId,
          emailSent,
          smsSent,
          warnings: errors.length ? errors : undefined,
          message: `Reminder sent for appointment on ${startTime.toLocaleDateString()} at ${appointmentTime} (${[emailSent && 'email', smsSent && 'SMS'].filter(Boolean).join(' + ')}).`,
        });
      }

      case 'get_claim_status': {
        const claimIdArg = args.claimId as number | undefined;
        const claimNumberArg = args.claimNumber as string | undefined;

        if (!claimIdArg && !claimNumberArg) {
          return JSON.stringify({ error: 'Please provide a claimId or claimNumber.' });
        }

        // Resolve claim
        let claim: any | undefined;
        if (claimIdArg) {
          claim = await storage.getClaim(claimIdArg);
        } else if (claimNumberArg) {
          const allClaims = await storage.getClaims(practiceId, { limit: 5000 });
          claim = allClaims.find((c: any) => c.claimNumber === claimNumberArg);
        }

        if (!claim) {
          return JSON.stringify({ error: `Claim not found.` });
        }

        // Practice ownership check
        if (claim.practiceId !== practiceId) {
          return JSON.stringify({ error: 'Claim does not belong to this practice.' });
        }

        if (claim.status === 'draft') {
          return JSON.stringify({
            error: 'This claim is still in draft status and has not been submitted yet. There is no clearinghouse status to check.',
          });
        }

        const patient = await storage.getPatient(claim.patientId);
        const practice = await storage.getPractice(practiceId);

        let insurance: any = null;
        if (claim.insuranceId) {
          insurance = await storage.getInsurance(claim.insuranceId);
        }

        if (!patient) {
          return JSON.stringify({ error: 'Patient record for this claim is missing.' });
        }

        const stediService = await import('../services/stediService');
        const stediKeyInfo = await stediService.getStediApiKeyForPractice(practiceId).catch(() => null);
        const stediApiKey = stediKeyInfo?.apiKey || process.env.STEDI_API_KEY;

        if (!stediApiKey) {
          return JSON.stringify({
            error: 'Clearinghouse (Stedi) is not configured. Status check unavailable.',
          });
        }

        try {
          const lineItems = await storage.getClaimLineItems(claim.id);
          const dateOfService = lineItems[0]?.dateOfService || new Date().toISOString().split('T')[0];

          // Resolve payer trading-partner ID
          const payerRouting = await stediService.resolvePayerId(
            insurance?.name || patient.insuranceProvider || '',
            patient.insuranceProvider || null,
            insurance?.payerCode || null,
          );

          const statusResult = await stediService.checkClaimStatus(
            {
              claimId: claim.claimNumber || `CLM${claim.id}`,
              payer: { id: payerRouting.tradingPartnerId },
              provider: {
                npi: practice?.npi || '',
                taxId: practice?.taxId || '',
              },
              subscriber: {
                memberId: patient.insuranceId || patient.policyNumber || '',
                firstName: patient.firstName,
                lastName: patient.lastName,
                dateOfBirth: patient.dateOfBirth || '',
              },
              dateOfService,
              claimAmount: parseFloat(String(claim.totalAmount)),
            },
            practiceId,
          );

          if (statusResult.errors && statusResult.errors.length > 0 && statusResult.status === 'unknown') {
            // Log the unredacted error for debugging; only return a sanitized version to the assistant.
            logger.warn('get_claim_status:clearinghouse error', {
              practiceId,
              claimId: claim.id,
              errors: statusResult.errors,
            });
            return JSON.stringify({
              error: `Clearinghouse status check failed: ${sanitizeExternalErrors(statusResult.errors).join('; ')}`,
            });
          }

          return JSON.stringify({
            success: true,
            claimNumber: claim.claimNumber,
            payer: insurance?.name || patient.insuranceProvider || 'Unknown',
            currentStatus: statusResult.status,
            statusCategoryCode: statusResult.statusCategoryCode,
            statusCategoryValue: statusResult.statusCategoryValue,
            statusCode: statusResult.statusCode,
            statusDescription: statusResult.statusDescription,
            lastStatusDate: statusResult.paidDate || new Date().toISOString().split('T')[0],
            paidAmount: statusResult.paidAmount,
            paidDate: statusResult.paidDate,
            checkNumber: statusResult.checkNumber,
            denialReason: statusResult.denialReason,
            totalBilled: claim.totalAmount,
            patient: `${patient.firstName} ${patient.lastName}`,
            errors: sanitizeExternalErrors(statusResult.errors),
            message: `Claim ${claim.claimNumber} status from ${insurance?.name || patient.insuranceProvider || 'payer'}: ${statusResult.statusCategoryValue || statusResult.status}.`,
          });
        } catch (err: any) {
          logger.warn('get_claim_status:exception', {
            practiceId,
            claimId: claim.id,
            error: err?.message,
          });
          return JSON.stringify({
            error: `Failed to check claim status: ${sanitizeExternalError(err?.message)}`,
          });
        }
      }

      case 'create_appointment_self_pay_invoice': {
        // P0.4: explicit self-pay (skip-claim) path. Reuses createPatientPaymentLink
        // — no new Stripe primitive needed. Tenant-guards through the appointment;
        // auto-computes amount from appointmentType.price/duration when not supplied.
        if (!stripeService.isStripeConfigured()) {
          return JSON.stringify({ error: 'Stripe is not configured. Set STRIPE_SECRET_KEY to enable self-pay invoicing.' });
        }
        const appointmentId = args.appointmentId as number;
        if (!Number.isFinite(appointmentId)) {
          return JSON.stringify({ error: 'appointmentId is required and must be a number.' });
        }
        const appt = await storage.getAppointment(appointmentId);
        if (!appt) return JSON.stringify({ error: `Appointment ${appointmentId} not found.` });
        if (appt.practiceId !== practiceId) {
          return JSON.stringify({ error: 'Appointment is not in this practice.' });
        }
        const apptPatient = appt.patientId ? await storage.getPatient(appt.patientId) : null;
        if (!apptPatient) return JSON.stringify({ error: 'Appointment has no associated patient — cannot generate invoice.' });
        // Compute the amount.
        // Priority: explicit arg → appointmentType.price → fallback flat rate.
        let amountDollars = args.amount as number | undefined;
        if (typeof amountDollars !== 'number' || !Number.isFinite(amountDollars)) {
          const apptTypeId = (appt as any).appointmentTypeId as number | null | undefined;
          if (apptTypeId) {
            const aptType = await storage.getAppointmentType(apptTypeId);
            // appointmentTypes.price is the catalog rate per session (already a session-total decimal).
            const rate = aptType?.price ? parseFloat(aptType.price as any) : NaN;
            if (Number.isFinite(rate) && rate > 0) {
              amountDollars = rate;
            }
          }
        }
        if (typeof amountDollars !== 'number' || !Number.isFinite(amountDollars) || amountDollars <= 0) {
          return JSON.stringify({
            error: 'Could not determine an invoice amount. Either supply `amount` explicitly, or configure a price on the appointment type.',
          });
        }
        if (amountDollars > 10000) {
          return JSON.stringify({ error: 'Self-pay invoice amount exceeds the $10,000 cap from the assistant.' });
        }
        const startTimeIso = (appt as any).startTime
          ? new Date((appt as any).startTime).toISOString().split('T')[0]
          : '';
        const description = (args.description as string)
          || stripeService.neutralAppointmentPaymentDescription(appt.id, startTimeIso || undefined);
        const paymentLink = await stripeService.createPatientPaymentLink({
          amount: Math.round(amountDollars * 100), // cents
          patientName: `${apptPatient.firstName} ${apptPatient.lastName}`,
          practiceId,
          patientId: apptPatient.id,
          description,
        });
        return JSON.stringify({
          success: true,
          appointment: {
            id: appt.id,
            patient: `${apptPatient.firstName} ${apptPatient.lastName}`,
            date: startTimeIso,
          },
          invoice: {
            amount: amountDollars.toFixed(2),
            currency: 'USD',
            description,
            paymentLinkUrl: paymentLink.url,
            paymentLinkId: paymentLink.id,
          },
          message: `Self-pay invoice for $${amountDollars.toFixed(2)} created. Share this link with the parent: ${paymentLink.url}`,
        });
      }

      case 'create_invoice': {
        if (!stripeService.isStripeConfigured()) {
          return JSON.stringify({ error: 'Stripe is not configured. Set STRIPE_SECRET_KEY to enable patient invoicing.' });
        }

        const patientId = args.patientId as number | undefined;
        const amount = args.amount as number | undefined;
        const description = args.description as string | undefined;

        if (!patientId) return JSON.stringify({ error: 'patientId is required.' });
        if (typeof amount !== 'number' || amount <= 0) return JSON.stringify({ error: 'amount (in dollars) must be a positive number.' });
        // Hard cap to prevent runaway invoices from LLM error or prompt injection.
        // Anything above this should be created in the UI with an explicit human review.
        const INVOICE_MAX_DOLLARS = 10000;
        if (amount > INVOICE_MAX_DOLLARS) {
          return JSON.stringify({
            error: `Invoice amount $${amount.toFixed(2)} exceeds the assistant's $${INVOICE_MAX_DOLLARS.toLocaleString()} limit. Please create invoices over this amount through the billing UI.`,
          });
        }
        if (!description) return JSON.stringify({ error: 'description is required.' });

        const patient = await storage.getPatient(patientId);
        if (!patient) return JSON.stringify({ error: 'Patient not found.' });
        if ((patient as any).practiceId !== practiceId) {
          return JSON.stringify({ error: 'Access denied: patient belongs to a different practice.' });
        }
        const invoiceDemoBlock = rejectIfDemoData(patient, 'patient');
        if (invoiceDemoBlock) return invoiceDemoBlock;

        if (args.claimId) {
          const claim = await storage.getClaim(args.claimId as number);
          if (!claim || (claim as any).practiceId !== practiceId) {
            return JSON.stringify({ error: 'Linked claim not found or belongs to a different practice.' });
          }
        }

        const paymentIntent = await stripeService.createPatientPaymentIntent({
          amount: Math.round(amount * 100),
          patientEmail: (patient as any).email || '',
          patientName: `${patient.firstName || ''} ${patient.lastName || ''}`.trim(),
          practiceId,
          patientId,
          claimId: args.claimId as number | undefined,
          description,
        });

        return JSON.stringify({
          success: true,
          invoice: {
            id: paymentIntent.id,
            status: paymentIntent.status,
            amount,
            currency: paymentIntent.currency,
            description,
            patientName: `${patient.firstName} ${patient.lastName}`,
            patientId,
            claimId: args.claimId || null,
          },
          message: `Invoice for $${amount.toFixed(2)} created for ${patient.firstName} ${patient.lastName}. Use send_patient_payment_link to send the patient a payment link.`,
        });
      }

      case 'send_patient_payment_link': {
        if (!stripeService.isStripeConfigured()) {
          return JSON.stringify({ error: 'Stripe is not configured. Set STRIPE_SECRET_KEY to enable patient payment links.' });
        }

        const patientId = args.patientId as number | undefined;
        const invoiceId = args.invoiceId as string | undefined;
        const amount = args.amount as number | undefined;

        if (!patientId) return JSON.stringify({ error: 'patientId is required.' });
        if (!invoiceId && (typeof amount !== 'number' || amount <= 0)) {
          return JSON.stringify({ error: 'Either invoiceId or a positive amount (in dollars) is required.' });
        }

        const patient = await storage.getPatient(patientId);
        if (!patient) return JSON.stringify({ error: 'Patient not found.' });
        if ((patient as any).practiceId !== practiceId) {
          return JSON.stringify({ error: 'Access denied: patient belongs to a different practice.' });
        }
        const linkDemoBlock = rejectIfDemoData(patient, 'patient');
        if (linkDemoBlock) return linkDemoBlock;

        // Resolve charge amount: from invoice (Stripe payment intent) if invoiceId provided, else use amount
        let chargeAmountCents: number;
        let resolvedDescription: string;

        if (invoiceId) {
          try {
            const stripe = stripeService.getStripeInstance();
            const intent = await stripe.paymentIntents.retrieve(invoiceId);
            // Require metadata to be present AND match. An intent without our
            // metadata didn't originate from this app and must not be reused.
            if (intent.metadata?.practiceId !== String(practiceId)) {
              return JSON.stringify({ error: 'Invoice not found for this practice.' });
            }
            if (intent.metadata?.patientId !== String(patientId)) {
              return JSON.stringify({ error: 'Invoice is for a different patient.' });
            }
            chargeAmountCents = intent.amount;
            resolvedDescription = (args.message as string) || intent.description || stripeService.neutralPatientPaymentDescription(patientId);
          } catch (err) {
            return JSON.stringify({ error: `Could not retrieve invoice ${invoiceId}: ${err instanceof Error ? err.message : 'Unknown error'}` });
          }
        } else {
          chargeAmountCents = Math.round((amount as number) * 100);
          resolvedDescription = (args.message as string) || stripeService.neutralPatientPaymentDescription(patientId);
        }

        const paymentLink = await stripeService.createPatientPaymentLink({
          amount: chargeAmountCents,
          patientName: `${patient.firstName || ''} ${patient.lastName || ''}`.trim(),
          practiceId,
          patientId,
          description: resolvedDescription,
        });

        return JSON.stringify({
          success: true,
          paymentLink: {
            url: paymentLink.url,
            id: paymentLink.id,
            amount: chargeAmountCents / 100,
            patientName: `${patient.firstName} ${patient.lastName}`,
            patientId,
            invoiceId: invoiceId || null,
          },
          message: `Payment link created for ${patient.firstName} ${patient.lastName} ($${(chargeAmountCents / 100).toFixed(2)}). Share this URL with the patient: ${paymentLink.url}`,
        });
      }

      case 'summarize_recent_eobs': {
        const filterPatientId = typeof args.patientId === 'number' ? args.patientId : undefined;
        const daysBack = Number(args.daysBack) || 30;
        const cutoffDate = new Date();
        cutoffDate.setDate(cutoffDate.getDate() - daysBack);

        // If a patientId is provided, validate it belongs to this practice
        if (filterPatientId !== undefined) {
          const pat = await storage.getPatient(filterPatientId);
          if (!pat || pat.practiceId !== practiceId) {
            return JSON.stringify({ error: `Patient ${filterPatientId} not found in this practice.` });
          }
        }

        // Fetch EOB documents for this practice in the time window
        const whereClauses = [
          eq(patientPlanDocuments.practiceId, practiceId),
          eq(patientPlanDocuments.documentType, 'eob'),
          gte(patientPlanDocuments.createdAt, cutoffDate),
        ];
        if (filterPatientId !== undefined) {
          whereClauses.push(eq(patientPlanDocuments.patientId, filterPatientId));
        }

        const eobDocs = await db
          .select({
            id: patientPlanDocuments.id,
            patientId: patientPlanDocuments.patientId,
            fileName: patientPlanDocuments.fileName,
            status: patientPlanDocuments.status,
            parsedAt: patientPlanDocuments.parsedAt,
            createdAt: patientPlanDocuments.createdAt,
            patientFirstName: patients.firstName,
            patientLastName: patients.lastName,
          })
          .from(patientPlanDocuments)
          .innerJoin(patients, eq(patientPlanDocuments.patientId, patients.id))
          .where(and(...whereClauses))
          .orderBy(desc(patientPlanDocuments.createdAt))
          .limit(50);

        if (eobDocs.length === 0) {
          return JSON.stringify({
            count: 0,
            eobs: [],
            message: filterPatientId !== undefined
              ? `No EOBs uploaded for this patient in the last ${daysBack} days.`
              : `No EOBs have been uploaded in the last ${daysBack} days. Patients can upload EOBs through the patient portal documents flow.`,
          });
        }

        // Pull benefits rows linked to each EOB document
        const docIds: number[] = eobDocs.map((d: typeof eobDocs[number]) => d.id);
        const benefitsRows = docIds.length > 0
          ? await db
              .select()
              .from(patientPlanBenefits)
              .where(
                and(
                  eq(patientPlanBenefits.practiceId, practiceId),
                  sql`${patientPlanBenefits.documentId} IN (${sql.join(docIds.map((id: number) => sql`${id}`), sql`, `)})`,
                )
              )
          : [];
        const benefitsByDoc = new Map<number, typeof benefitsRows[number]>();
        for (const b of benefitsRows) {
          if (b.documentId != null) benefitsByDoc.set(b.documentId, b);
        }

        const eobs = eobDocs.map((doc: typeof eobDocs[number]) => {
          const benefits = benefitsByDoc.get(doc.id);
          const raw = (benefits?.rawExtractedData as Record<string, any> | null) || null;
          // Pull accumulator and recent-claims fields from raw JSON (parser stashes them there)
          const innDeductibleMet = raw?.inn_deductible_met ?? raw?.accumulators?.inn_deductible_met ?? null;
          const innOutOfPocketMet = raw?.inn_out_of_pocket_met ?? raw?.accumulators?.inn_out_of_pocket_met ?? null;
          const oonDeductibleMet = benefits?.oonDeductibleMet
            ?? raw?.oon_deductible_met
            ?? raw?.accumulators?.oon_deductible_met
            ?? null;
          const oonOutOfPocketMet = benefits?.oonOutOfPocketMet
            ?? raw?.oon_out_of_pocket_met
            ?? raw?.accumulators?.oon_out_of_pocket_met
            ?? null;
          const asOfDate = raw?.accumulator_as_of_date ?? raw?.accumulators?.as_of_date ?? null;
          const recentClaimsRaw = Array.isArray(raw?.recent_claims)
            ? raw.recent_claims
            : Array.isArray(raw?.eob_claims)
              ? raw.eob_claims
              : [];
          const recentClaims = recentClaimsRaw.slice(0, 6);

          return {
            documentId: doc.id,
            patientId: doc.patientId,
            patientName: `${decryptField(doc.patientFirstName) ?? ''} ${decryptField(doc.patientLastName) ?? ''}`.trim(),
            fileName: doc.fileName,
            status: doc.status,
            uploadedAt: doc.createdAt,
            parsedAt: doc.parsedAt,
            payerName: benefits?.insuranceProvider ?? null,
            planName: benefits?.planName ?? null,
            accumulators: {
              innDeductibleIndividual: benefits?.innDeductibleIndividual ?? null,
              innDeductibleMet,
              innOutOfPocketMax: benefits?.innOutOfPocketMax ?? null,
              innOutOfPocketMet,
              oonDeductibleIndividual: benefits?.oonDeductibleIndividual ?? null,
              oonDeductibleMet,
              oonOutOfPocketMax: benefits?.oonOutOfPocketMax ?? null,
              oonOutOfPocketMet,
              asOfDate,
            },
            recentClaims,
            parsed: !!benefits,
          };
        });

        return JSON.stringify({
          count: eobs.length,
          windowDays: daysBack,
          eobs,
          message: `Found ${eobs.length} EOB${eobs.length === 1 ? '' : 's'} uploaded in the last ${daysBack} days. Accumulator data is extracted from parsed EOBs and reflects the patient's deductible/out-of-pocket progress as of the EOB process date.`,
        });
      }

      case 'check_plan_document_status': {
        const targetPatientId = typeof args.patientId === 'number' ? args.patientId : undefined;
        if (!targetPatientId) {
          return JSON.stringify({ error: 'Please provide a patient ID.' });
        }

        const patient = await storage.getPatient(targetPatientId);
        if (!patient) {
          return JSON.stringify({ error: `Patient ${targetPatientId} not found.` });
        }
        if (patient.practiceId !== practiceId) {
          return JSON.stringify({ error: 'Patient does not belong to this practice.' });
        }

        const allDocs = await storage.getPlanDocuments(targetPatientId);
        // Only consider documents in this practice (defense in depth)
        const docs = allDocs.filter((d: typeof allDocs[number]) => d.practiceId === practiceId);

        if (docs.length === 0) {
          return JSON.stringify({
            patientId: targetPatientId,
            patientName: `${patient.firstName} ${patient.lastName}`,
            hasPlanDocument: false,
            hasSbc: false,
            documents: [],
            benefits: null,
            missingFields: [
              'planName', 'planType', 'insuranceProvider',
              'innDeductibleIndividual', 'innCoinsurancePercent', 'innOutOfPocketMax',
              'oonDeductibleIndividual', 'oonCoinsurancePercent', 'oonOutOfPocketMax',
              'mentalHealthVisitLimit', 'mentalHealthPriorAuthRequired', 'mentalHealthParity',
              'teleHealthCovered',
            ],
            message: `No plan documents on file for ${patient.firstName} ${patient.lastName}. Ask the patient to upload an SBC (Summary of Benefits and Coverage) through the patient portal — it unlocks accurate per-session cost estimates and stronger appeal arguments.`,
          });
        }

        const sbcDocs = docs.filter((d: typeof docs[number]) => d.documentType === 'sbc');
        const eobDocs = docs.filter((d: typeof docs[number]) => d.documentType === 'eob');
        const otherDocs = docs.filter((d: typeof docs[number]) => d.documentType !== 'sbc' && d.documentType !== 'eob');

        const benefits = await storage.getPatientPlanBenefits(targetPatientId);
        const raw = (benefits?.rawExtractedData as Record<string, any> | null) || null;

        // Determine missing fields — anything important that's null/undefined
        const importantFieldKeys: string[] = [
          'planName', 'planType', 'insuranceProvider',
          'innDeductibleIndividual', 'innCoinsurancePercent', 'innOutOfPocketMax',
          'oonDeductibleIndividual', 'oonCoinsurancePercent', 'oonOutOfPocketMax',
          'mentalHealthVisitLimit', 'mentalHealthPriorAuthRequired', 'mentalHealthParity',
          'teleHealthCovered', 'allowedAmountMethod',
        ];

        const missingFields: string[] = [];
        if (benefits) {
          for (const key of importantFieldKeys) {
            const v = (benefits as any)[key];
            if (v === null || v === undefined || v === '') missingFields.push(key);
          }
        }

        return JSON.stringify({
          patientId: targetPatientId,
          patientName: `${patient.firstName} ${patient.lastName}`,
          hasPlanDocument: docs.length > 0,
          hasSbc: sbcDocs.length > 0,
          counts: {
            sbc: sbcDocs.length,
            eob: eobDocs.length,
            other: otherDocs.length,
          },
          documents: docs.map((d: typeof docs[number]) => ({
            id: d.id,
            documentType: d.documentType,
            fileName: d.fileName,
            status: d.status,
            uploadedAt: d.createdAt,
            parsedAt: d.parsedAt,
            parseError: d.parseError,
          })),
          benefits: benefits ? {
            id: benefits.id,
            planName: benefits.planName,
            planType: benefits.planType,
            insuranceProvider: benefits.insuranceProvider,
            groupNumber: benefits.groupNumber,
            policyNumber: benefits.policyNumber,
            effectiveDate: benefits.effectiveDate,
            terminationDate: benefits.terminationDate,
            innDeductibleIndividual: benefits.innDeductibleIndividual,
            innCoinsurancePercent: benefits.innCoinsurancePercent,
            innOutOfPocketMax: benefits.innOutOfPocketMax,
            oonDeductibleIndividual: benefits.oonDeductibleIndividual,
            oonDeductibleFamily: benefits.oonDeductibleFamily,
            oonCoinsurancePercent: benefits.oonCoinsurancePercent,
            oonOutOfPocketMax: benefits.oonOutOfPocketMax,
            oonDeductibleMet: benefits.oonDeductibleMet,
            oonOutOfPocketMet: benefits.oonOutOfPocketMet,
            mentalHealthParity: benefits.mentalHealthParity,
            mentalHealthVisitLimit: benefits.mentalHealthVisitLimit,
            mentalHealthVisitsUsed: benefits.mentalHealthVisitsUsed,
            mentalHealthPriorAuthRequired: benefits.mentalHealthPriorAuthRequired,
            mentalHealthCopay: benefits.mentalHealthCopay,
            allowedAmountMethod: benefits.allowedAmountMethod,
            allowedAmountPercent: benefits.allowedAmountPercent,
            teleHealthCovered: benefits.teleHealthCovered,
            teleHealthOonSameAsInPerson: benefits.teleHealthOonSameAsInPerson,
            extractionConfidence: benefits.extractionConfidence,
            innDeductibleMet: raw?.inn_deductible_met ?? raw?.accumulators?.inn_deductible_met ?? null,
            innOutOfPocketMet: raw?.inn_out_of_pocket_met ?? raw?.accumulators?.inn_out_of_pocket_met ?? null,
            accumulatorAsOfDate: raw?.accumulator_as_of_date ?? raw?.accumulators?.as_of_date ?? null,
          } : null,
          missingFields,
          message: benefits
            ? `${patient.firstName} has ${docs.length} plan document(s) on file (${sbcDocs.length} SBC, ${eobDocs.length} EOB). ${missingFields.length === 0 ? 'All key benefit fields were extracted.' : `${missingFields.length} important field(s) are missing — consider asking the patient to upload an additional document.`}`
            : `${patient.firstName} has ${docs.length} document(s) uploaded but parsing has not produced a benefits record yet${docs.some((d) => d.status === 'failed') ? ' (some uploads failed parsing)' : ''}.`,
        });
      }

      case 'get_appeal_outcomes': {
        const daysBack = Number(args.daysBack) || 365;
        const payerNameFilter = typeof args.payerName === 'string' ? args.payerName.trim() : '';
        const horizon = new Date();
        horizon.setDate(horizon.getDate() - daysBack);

        // Pull all resolved (or active) appeals for the practice in window.
        const appealRows = await db
          .select({
            id: appeals.id,
            claimId: appeals.claimId,
            status: appeals.status,
            denialCategory: appeals.denialCategory,
            keyArguments: appeals.keyArguments,
            appealedAmount: appeals.appealedAmount,
            recoveredAmount: appeals.recoveredAmount,
            createdAt: appeals.createdAt,
          })
          .from(appeals)
          .where(and(
            eq(appeals.practiceId, practiceId),
            gte(appeals.createdAt, horizon),
          ));

        // Build a claimId -> payerName map for grouping (and filtering).
        const claimIds: number[] = Array.from(new Set(
          appealRows.map((r: any) => r.claimId).filter((v: any): v is number => typeof v === 'number')
        ));
        const claimToPayer = new Map<number, string>();
        if (claimIds.length > 0) {
          const claimRows = await db
            .select({ id: claims.id, insuranceId: claims.insuranceId })
            .from(claims)
            .where(and(eq(claims.practiceId, practiceId), inArray(claims.id, claimIds)));
          const insuranceIds: number[] = Array.from(new Set(
            claimRows.map((c: any) => c.insuranceId).filter((v: any): v is number => typeof v === 'number')
          ));
          const insuranceNameById = new Map<number, string>();
          if (insuranceIds.length > 0) {
            const insRows = await db
              .select({ id: insurances.id, name: insurances.name })
              .from(insurances)
              .where(inArray(insurances.id, insuranceIds));
            for (const ins of insRows) {
              if (typeof ins.name === 'string') insuranceNameById.set(ins.id, ins.name);
            }
          }
          for (const c of claimRows) {
            const name = c.insuranceId != null ? insuranceNameById.get(c.insuranceId) : undefined;
            claimToPayer.set(c.id, name || 'Unknown payer');
          }
        }

        // Filter by payer if requested.
        const filtered = payerNameFilter
          ? appealRows.filter((r: any) => {
              const p = claimToPayer.get(r.claimId) || '';
              return p.toLowerCase().includes(payerNameFilter.toLowerCase());
            })
          : appealRows;

        // Resolved = won/lost/partial (excludes draft/ready/submitted/in_review).
        const resolved = filtered.filter((r: any) =>
          r.status === 'won' || r.status === 'lost' || r.status === 'partial'
        );

        const wonCount = resolved.filter((r: any) => r.status === 'won').length;
        const partialCount = resolved.filter((r: any) => r.status === 'partial').length;
        const lostCount = resolved.filter((r: any) => r.status === 'lost').length;
        const overallWinRate = resolved.length > 0
          ? Math.round(((wonCount + partialCount) / resolved.length) * 1000) / 10
          : null;

        // Win rate by payer (resolved only).
        const byPayer = new Map<string, { won: number; partial: number; lost: number; total: number; recovered: number }>();
        for (const r of resolved) {
          const payer = claimToPayer.get((r as any).claimId) || 'Unknown payer';
          const e = byPayer.get(payer) || { won: 0, partial: 0, lost: 0, total: 0, recovered: 0 };
          e.total += 1;
          if (r.status === 'won') e.won += 1;
          else if (r.status === 'partial') e.partial += 1;
          else if (r.status === 'lost') e.lost += 1;
          const rec = r.recoveredAmount ? Number(r.recoveredAmount) : 0;
          if (!Number.isNaN(rec)) e.recovered += rec;
          byPayer.set(payer, e);
        }
        const winRateByPayer = Array.from(byPayer.entries())
          .map(([payer, e]) => ({
            payer,
            totalAppeals: e.total,
            won: e.won,
            partial: e.partial,
            lost: e.lost,
            winRate: Math.round(((e.won + e.partial) / e.total) * 1000) / 10,
            totalRecovered: Math.round(e.recovered * 100) / 100,
          }))
          .sort((a, b) => b.totalAppeals - a.totalAppeals);

        // Win rate by denial reason / category (resolved only).
        const byCategory = new Map<string, { won: number; partial: number; lost: number; total: number }>();
        for (const r of resolved) {
          const cat = (r as any).denialCategory || 'uncategorized';
          const e = byCategory.get(cat) || { won: 0, partial: 0, lost: 0, total: 0 };
          e.total += 1;
          if (r.status === 'won') e.won += 1;
          else if (r.status === 'partial') e.partial += 1;
          else if (r.status === 'lost') e.lost += 1;
          byCategory.set(cat, e);
        }
        const winRateByDenialReason = Array.from(byCategory.entries())
          .map(([category, e]) => ({
            denialCategory: category,
            totalAppeals: e.total,
            won: e.won,
            partial: e.partial,
            lost: e.lost,
            winRate: Math.round(((e.won + e.partial) / e.total) * 1000) / 10,
          }))
          .sort((a, b) => b.totalAppeals - a.totalAppeals);

        // Top winning argument patterns: tally key_arguments from won/partial.
        const argTally = new Map<string, { winCount: number; totalCount: number }>();
        for (const r of resolved) {
          const argList = (r as any).keyArguments;
          if (!Array.isArray(argList)) continue;
          const isWin = r.status === 'won' || r.status === 'partial';
          for (const raw of argList) {
            if (typeof raw !== 'string') continue;
            const arg = raw.trim().replace(/\s+/g, ' ');
            if (arg.length === 0) continue;
            const e = argTally.get(arg) || { winCount: 0, totalCount: 0 };
            e.totalCount += 1;
            if (isWin) e.winCount += 1;
            argTally.set(arg, e);
          }
        }
        const topWinningArguments = Array.from(argTally.entries())
          .filter(([, e]) => e.winCount > 0)
          .map(([argument, e]) => ({
            argument,
            winCount: e.winCount,
            totalCount: e.totalCount,
            winRate: Math.round((e.winCount / e.totalCount) * 1000) / 10,
          }))
          .sort((a, b) => b.winCount - a.winCount || b.winRate - a.winRate)
          .slice(0, 10);

        return JSON.stringify({
          windowDays: daysBack,
          payerFilter: payerNameFilter || null,
          totalAppeals: filtered.length,
          resolvedAppeals: resolved.length,
          inProgressAppeals: filtered.length - resolved.length,
          won: wonCount,
          partial: partialCount,
          lost: lostCount,
          overallWinRate,
          winRateByPayer,
          winRateByDenialReason,
          topWinningArguments,
          message: resolved.length === 0
            ? 'No resolved appeals in this window yet, so win rates are not available.'
            : `Across ${resolved.length} resolved appeal(s) in the last ${daysBack} day(s), the overall win rate is ${overallWinRate}%.`,
        });
      }

      case 'get_provider_productivity': {
        const endDate = args.endDate ? new Date(String(args.endDate)) : new Date();
        const startDate = args.startDate
          ? new Date(String(args.startDate))
          : (() => { const d = new Date(); d.setDate(d.getDate() - 30); return d; })();
        if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
          return JSON.stringify({ error: 'Invalid startDate or endDate. Use YYYY-MM-DD.' });
        }
        if (endDate.getTime() < startDate.getTime()) {
          return JSON.stringify({ error: 'endDate must be on or after startDate.' });
        }
        // Normalize end-of-day for inclusive end.
        const endInclusive = new Date(endDate);
        endInclusive.setHours(23, 59, 59, 999);
        const providerIdFilter = typeof args.providerId === 'string' && args.providerId.trim().length > 0
          ? args.providerId.trim()
          : null;

        // Get the provider list for the practice (therapists).
        const therapists = await storage.getTherapistsByPractice(practiceId);
        const providerList = providerIdFilter
          ? therapists.filter((t: any) => t.id === providerIdFilter)
          : therapists;

        if (providerList.length === 0) {
          return JSON.stringify({
            startDate: startDate.toISOString().slice(0, 10),
            endDate: endDate.toISOString().slice(0, 10),
            providers: [],
            message: providerIdFilter
              ? 'No therapist found with that providerId in this practice.'
              : 'No therapists found for this practice.',
          });
        }

        const providerIds: string[] = providerList.map((p: any) => p.id).filter((v: any): v is string => typeof v === 'string');

        // Appointments completed (status='completed') by therapist in window.
        const apptRows = await db
          .select({
            therapistId: appointments.therapistId,
            count: sql<number>`count(*)::int`,
          })
          .from(appointments)
          .where(and(
            eq(appointments.practiceId, practiceId),
            eq(appointments.status, 'completed'),
            gte(appointments.startTime, startDate),
            lte(appointments.startTime, endInclusive),
            inArray(appointments.therapistId, providerIds),
          ))
          .groupBy(appointments.therapistId);
        const apptCount = new Map<string, number>();
        for (const row of apptRows) {
          if (row.therapistId) apptCount.set(row.therapistId, Number(row.count) || 0);
        }

        // SOAP notes written: total + unsigned. Notes link to therapist via
        // soap_notes.therapistId (nullable until signed) AND via the parent
        // treatment_session.therapistId. We attribute the note to the
        // SESSION's therapist so unsigned notes are still counted for the
        // right person, and treat "unsigned" as therapistSignedAt IS NULL.
        const soapRows = await db
          .select({
            sessionTherapistId: treatmentSessions.therapistId,
            therapistSignedAt: soapNotes.therapistSignedAt,
          })
          .from(soapNotes)
          .innerJoin(treatmentSessions, eq(soapNotes.sessionId, treatmentSessions.id))
          .where(and(
            eq(treatmentSessions.practiceId, practiceId),
            inArray(treatmentSessions.therapistId, providerIds),
            gte(soapNotes.createdAt, startDate),
            lte(soapNotes.createdAt, endInclusive),
          ));
        const soapTotal = new Map<string, number>();
        const soapUnsigned = new Map<string, number>();
        for (const r of soapRows) {
          const tid = (r as any).sessionTherapistId;
          if (!tid) continue;
          soapTotal.set(tid, (soapTotal.get(tid) || 0) + 1);
          if (!(r as any).therapistSignedAt) {
            soapUnsigned.set(tid, (soapUnsigned.get(tid) || 0) + 1);
          }
        }

        // Claims submitted + total billed: claims attribute to a therapist
        // via the linked treatment session. We count claims past draft status
        // using submittedAt when present, otherwise createdAt. Date filtering
        // is pushed to SQL so practices with years of claims don't load the
        // entire history into memory.
        const claimRows = await db
          .select({
            sessionTherapistId: treatmentSessions.therapistId,
            status: claims.status,
            totalAmount: claims.totalAmount,
          })
          .from(claims)
          .innerJoin(treatmentSessions, eq(claims.sessionId, treatmentSessions.id))
          .where(and(
            eq(claims.practiceId, practiceId),
            inArray(treatmentSessions.therapistId, providerIds),
            sql`${claims.status} NOT IN ('draft', 'voided')`,
            or(
              and(isNotNull(claims.submittedAt), gte(claims.submittedAt, startDate), lte(claims.submittedAt, endInclusive)),
              and(isNull(claims.submittedAt), gte(claims.createdAt, startDate), lte(claims.createdAt, endInclusive)),
            ),
          ));
        const claimsSubmitted = new Map<string, number>();
        const totalBilled = new Map<string, number>();
        for (const r of claimRows) {
          const tid = (r as any).sessionTherapistId;
          if (!tid) continue;
          claimsSubmitted.set(tid, (claimsSubmitted.get(tid) || 0) + 1);
          const amt = r.totalAmount ? Number(r.totalAmount) : 0;
          if (!Number.isNaN(amt)) totalBilled.set(tid, (totalBilled.get(tid) || 0) + amt);
        }

        const providers = providerList.map((p: any) => {
          const fullName = [p.firstName, p.lastName].filter(Boolean).join(' ').trim() || p.email || p.id;
          return {
            providerId: p.id,
            name: fullName,
            credentials: p.credentials || null,
            appointmentsCompleted: apptCount.get(p.id) || 0,
            soapNotesWritten: soapTotal.get(p.id) || 0,
            unsignedNotes: soapUnsigned.get(p.id) || 0,
            claimsSubmitted: claimsSubmitted.get(p.id) || 0,
            totalBilled: Math.round((totalBilled.get(p.id) || 0) * 100) / 100,
          };
        }).sort((a, b) => b.appointmentsCompleted - a.appointmentsCompleted);

        return JSON.stringify({
          startDate: startDate.toISOString().slice(0, 10),
          endDate: endDate.toISOString().slice(0, 10),
          providerCount: providers.length,
          providers,
        });
      }

      // ── Clinical documentation: initial evaluations + progress notes ──
      // Shapes and tenant guards live in services/clinicalDocAssistantTools
      // and are shared verbatim with the MCP surface (mcp/tools/clinical.ts).
      case 'get_patient_evaluations': {
        const result = await listPatientEvaluationsForAssistant(Number(args.patientId), practiceId);
        return JSON.stringify(result);
      }

      case 'get_initial_evaluation': {
        const result = await getEvaluationForAssistant(Number(args.evaluationId), practiceId);
        return JSON.stringify(result);
      }

      case 'create_initial_evaluation': {
        // Mutation — only reaches here after the user clicks Confirm on the
        // proposal card (MUTATION_TOOLS gate in the chat loop).
        if (!userId) {
          return JSON.stringify({ error: 'Cannot create an evaluation without an authenticated user.' });
        }
        const result = await createDraftInitialEvaluationForAssistant({
          patientId: Number(args.patientId),
          practiceId,
          therapistId: userId,
          evaluationDate: typeof args.evaluationDate === 'string' ? args.evaluationDate : undefined,
        });
        return JSON.stringify(result);
      }

      case 'get_patient_progress_notes': {
        const result = await listPatientProgressNotesForAssistant(Number(args.patientId), practiceId);
        return JSON.stringify(result);
      }

      case 'get_progress_note': {
        const result = await getProgressNoteForAssistant(Number(args.noteId), practiceId);
        return JSON.stringify(result);
      }

      case 'get_progress_note_cadence': {
        const result = await getProgressNoteCadenceForAssistant(Number(args.patientId), practiceId);
        return JSON.stringify(result);
      }

      default:
        return JSON.stringify({ error: `Unknown tool: ${toolName}` });
    }
  } catch (error) {
    // DrizzleQueryError's own .message is just "Failed query: <sql>\nparams:
    // <params>" -- the actual Postgres reason (constraint violated, bad
    // type, etc.) lives on .cause, the underlying pg driver error. Prefer
    // it so a thrown DB error carries something diagnosable instead of a
    // useless SQL dump -- this is also what ends up (truncated) in
    // auto-filed support tickets via the report_issue tool, so burning the
    // character budget on the column list instead of the real reason made
    // every such ticket undiagnosable from its own text.
    const cause = (error as any)?.cause;
    const reason = cause instanceof Error ? cause.message : error instanceof Error ? error.message : String(error);
    logger.error('AI assistant tool execution error', {
      tool: toolName,
      error: reason,
    });
    return JSON.stringify({
      error: `Failed to retrieve data: ${reason}`,
    });
  }
}

// (generateDisputeLetterText moved to server/services/underpaymentReviewService.ts
//  so the in-app and MCP surfaces emit identical dispute letters.)

// POST /api/ai/assistant - Chat with the AI assistant
router.post('/assistant', isAuthenticated, async (req: any, res: Response) => {
  try {
    const client = getAnthropicClient();
    if (!client) {
      return res.status(503).json({
        message:
          'AI assistant requires a Claude API key to be configured. Please set the ANTHROPIC_API_KEY environment variable.',
        requiresConfig: true,
      });
    }

    const { message, conversationHistory, pageContext, clientDate } = req.body;

    if (!message || typeof message !== 'string' || message.trim().length === 0) {
      return res.status(400).json({ error: 'Message is required.' });
    }

    if (message.length > 2000) {
      return res.status(400).json({ error: 'Message is too long. Please keep it under 2000 characters.' });
    }

    // Get practice context for data queries. Fail closed: no context means we
    // must NOT default to practice 1 (a real practice) and expose its data via
    // the assistant's tools.
    const context = await getUserPracticeContext(req);
    if (!context) {
      return res.status(403).json({ error: 'No practice context for this user' });
    }
    const practiceId = context.practiceId;
    const userId = context.userId;
    const userRole = context.role;
    // Skip server-side chat persistence for shared "Try Demo" accounts so
    // each demo visitor sees a clean slate and prior visitors' questions
    // (which may include PHI-shaped test data) don't leak to the next one.
    const persistConversation = !!userId && !context?.isDemoUser;

    // Build a per-request system prompt: role-specific opener + current page.
    // Falls back to the base prompt when either is missing.
    const safePageContext = cleanPageContext(pageContext);
    const safeClientDate =
      typeof clientDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(clientDate)
        ? clientDate
        : null;
    const systemPrompt = buildSystemPrompt({
      role: userRole,
      pageContext: safePageContext,
      clientDate: safeClientDate,
    });

    // --- Cost Optimization #3: Check per-practice rate limit ---
    let billingPlan: string | null = null;
    try {
      const practice = await storage.getPractice(practiceId);
      billingPlan = practice?.billingPlan || null;
    } catch {
      // Non-blocking — default to free tier limit
    }

    const rateCheck = await checkPracticeRateLimit(practiceId, billingPlan);
    if (!rateCheck.allowed) {
      return res.json({
        response: "You've reached your daily assistant limit. Upgrade your plan for more, or try again tomorrow.",
        suggestedActions: [{ label: 'View Plans', path: '/settings' }],
        tokensUsed: 0,
        rateLimited: true,
      });
    }

    // --- Cost Optimization #2: Check response cache ---
    const cacheKey = normalizeCacheKey(message);
    if (isCacheableQuestion(message)) {
      const cached = getCachedResponse(cacheKey);
      if (cached) {
        // Still count toward rate limit
        incrementPracticeUsage(practiceId);
        return res.json({
          response: cached.content,
          suggestedActions: cached.suggestedActions,
          tokensUsed: 0,
          cached: true,
        });
      }
    }

    // --- Cost Optimization #1: Select model based on complexity ---
    const selectedModel = selectModel(message, conversationHistory);

    // Build conversation messages for Claude
    const messages: Anthropic.MessageParam[] = [];

    // Add conversation history (limit to last 20 messages to control token usage)
    if (Array.isArray(conversationHistory)) {
      const recentHistory = conversationHistory.slice(-20);
      for (const msg of recentHistory) {
        if (msg.role === 'user' || msg.role === 'assistant') {
          messages.push({
            role: msg.role,
            content: String(msg.content || ''),
          });
        }
      }
    }

    // Add the current user message
    messages.push({ role: 'user', content: message.trim() });

    // Track which model is actually used (may upgrade mid-conversation)
    let currentModel = selectedModel;

    // --- Streaming (opt-in via body.stream) -------------------------------
    // When the client requests a stream, we forward the model's text deltas
    // over SSE so the answer materializes live instead of arriving after the
    // full (often multi-second, multi-tool) turn completes. Every downstream
    // branch below — tool loop, proposal gating, hallucination safeguard,
    // persistence — is UNCHANGED: it operates on the resolved final message,
    // which `.finalMessage()` returns in the exact same shape as
    // `messages.create()`. Non-streaming callers (tests, MCP, older clients)
    // hit the original code path. The cache-hit / rate-limit early returns
    // above already responded with plain JSON before we get here, and the
    // client's streamRequest() falls back to JSON when the response isn't SSE.
    const wantStream = req.body?.stream === true;
    if (wantStream) {
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
    }
    const sendEvent = (event: string, data: unknown) => {
      if (!wantStream || res.writableEnded || res.destroyed) return;
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        /* socket closed mid-write */
      }
    };
    // Tracks the controller for the model call currently in flight, so we can
    // abort it on (a) client disconnect and (b) a turn timeout — preventing an
    // abandoned/timed-out stream from continuing to generate (and, when
    // streaming, from writing deltas concurrently with a fallback stream).
    let activeController: AbortController | null = null;
    res.on('close', () => {
      if (!res.writableEnded) activeController?.abort();
    });
    // Runs one model turn. Streams text deltas to the client when wantStream;
    // returns the same Anthropic.Message either way so loop logic is identical.
    const runModel = async (model: string): Promise<Anthropic.Message> => {
      const controller = new AbortController();
      activeController = controller;
      const params = {
        model,
        system: systemPrompt,
        messages,
        // Filtered by role: a tool Blanche can see is a tool she will offer,
        // and "I can pull that up" followed by a refusal is worse than never
        // offering. Enforcement still happens in executeTool.
        tools: toolsForRole(assistantTools, userRole),
        max_tokens: 1500,
        temperature: 0.4,
      };
      if (!wantStream) {
        return (await client.messages.create(params, { signal: controller.signal })) as Anthropic.Message;
      }
      const s = client.messages.stream(params, { signal: controller.signal });
      s.on('text', (t: string) => sendEvent('delta', { text: t }));
      return await s.finalMessage();
    };
    // Bounds a single model turn to ANTHROPIC_TIMEOUT_MS. On timeout it aborts
    // the in-flight call (so a streaming turn stops emitting deltas before any
    // fallback starts) and rejects. Each call gets its OWN fresh timer — the
    // previous implementation reused one timeoutPromise across the Haiku→Sonnet
    // fallback, so once it fired the fallback race rejected immediately and the
    // fallback never actually ran.
    const ANTHROPIC_TIMEOUT_MS = 60_000;
    const runModelWithTimeout = async (model: string): Promise<Anthropic.Message> => {
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          activeController?.abort();
          reject(new Error('API timeout'));
        }, ANTHROPIC_TIMEOUT_MS);
      });
      const modelPromise = runModel(model);
      // If the timeout wins, modelPromise becomes an orphan; swallow its
      // post-abort rejection so it can't surface as an unhandledRejection.
      modelPromise.catch(() => {});
      try {
        return (await Promise.race([modelPromise, timeoutPromise])) as Anthropic.Message;
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }
    };

    // First API call - may include tool use (with fallback to Sonnet if Haiku fails)
    let response: any;
    try {
      response = await runModel(currentModel);
    } catch (modelErr: any) {
      // If Haiku fails (404, overloaded, etc.), retry with Sonnet
      if (currentModel === MODEL_HAIKU) {
        logger.warn('Haiku failed, falling back to Sonnet', { error: modelErr.message });
        currentModel = MODEL_SONNET;
        response = await runModel(currentModel);
      } else {
        throw modelErr;
      }
    }

    // Phase 4: collect proposals for any mutation tools Blanche tries to
    // invoke. Web requests always gate mutations; the user has to confirm
    // each one via the proposal card before it actually executes.
    const pendingProposals: Array<{
      id: string;
      toolName: string;
      summary: string;
      args: Record<string, any>;
    }> = [];

    // navigate_user's result (JSON `{action, path, label}`) only ever reached
    // the model as a tool_result - nothing captured it for the client, so
    // Blanche would narrate "I'm sending you there now" while the frontend
    // did nothing. Collected here and merged into suggestedActions below,
    // the same clickable-button path the [Action: ...] text convention uses.
    const navigationActions: { label: string; path: string }[] = [];

    // Handle tool use (up to 3 rounds to avoid infinite loops)
    let toolRounds = 0;
    while (response.stop_reason === 'tool_use' && toolRounds < 3) {
      toolRounds++;

      // Add assistant response with tool use blocks
      messages.push({ role: 'assistant', content: response.content });

      // Execute all tool calls and build tool results
      const toolResults: Anthropic.ToolResultBlockParam[] = [];
      for (const block of response.content) {
        if (block.type === 'tool_use') {
          // Smart model routing: upgrade to Sonnet if a complex tool is invoked
          if (currentModel === MODEL_HAIKU && SONNET_TOOLS.has(block.name)) {
            currentModel = MODEL_SONNET;
          }

          const args = (block.input as Record<string, unknown>) || {};

          // Phase 4 gate: if this is a mutation tool, defer execution and
          // queue a proposal for the user to confirm in the chat. Tell Claude
          // a synthetic tool_result so she can continue the turn (e.g. say
          // "I'd like to do X — please confirm below").
          if (MUTATION_TOOLS.has(block.name)) {
            const proposal = await createProposal({
              userId,
              practiceId,
              toolName: block.name,
              args: args as Record<string, any>,
            });
            pendingProposals.push({
              id: proposal.id,
              toolName: proposal.toolName,
              summary: proposal.summary,
              args: proposal.args,
            });
            toolResults.push({
              type: 'tool_result',
              tool_use_id: block.id,
              content: JSON.stringify({
                status: 'awaiting_user_confirmation',
                proposalId: proposal.id,
                summary: proposal.summary,
                message:
                  'I have queued this action for the user to confirm in the chat. Briefly explain what you proposed and ask them to click Confirm or Cancel.',
              }),
            });
            logger.info('Blanche proposal queued', {
              proposalId: proposal.id,
              toolName: block.name,
              userId,
              practiceId,
            });
            continue;
          }

          const toolResult = await executeTool(block.name, args, practiceId, userId, userRole);
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: toolResult,
          });

          if (block.name === 'navigate_user') {
            const navAction = parseNavigateActionResult(toolResult);
            if (navAction) navigationActions.push(navAction);
          }
        }
      }

      // Add tool results as user message
      messages.push({ role: 'user', content: toolResults });

      // Get next response (may now be upgraded to Sonnet) with timeout and fallback.
      // 60s ceiling: enough headroom for multi-round tool use (Rule 7 means
      // mutations now do a read-tool lookup first, which adds 5-10s of
      // latency to any "cancel/reschedule by description" turn). The
      // previous 30s cap was clipping legitimate multi-action requests.
      try {
        response = await runModelWithTimeout(currentModel);
      } catch (toolLoopErr: any) {
        // If Haiku failed, fall back to Sonnet
        if (currentModel === MODEL_HAIKU) {
          logger.warn('Tool-loop Haiku failed, falling back to Sonnet', { error: toolLoopErr.message });
          currentModel = MODEL_SONNET;
          response = await runModelWithTimeout(currentModel);
        } else {
          throw toolLoopErr;
        }
      }
    }

    // Extract text content from response
    const textBlocks = response.content.filter((b: any): b is Anthropic.TextBlock => b.type === 'text');
    // Default text when Claude returns no text blocks. With the Phase 4
    // proposal flow, it's common for Claude to emit ONLY tool calls and
    // skip a closing text block — the proposal card itself carries the
    // user-facing message. The old "I apologize, but I was unable to
    // generate a response" fallback made successful proposal turns look
    // like errors. Now we tailor the fallback to whether proposals are
    // pending: if yes, point the user at the card; if no, the original
    // apology is still appropriate (Claude truly returned nothing).
    const joinedText = textBlocks.map((b: Anthropic.TextBlock) => b.text).join('\n');
    const content =
      joinedText ||
      (pendingProposals.length > 0
        ? "I've queued the action below for your review — click **Confirm** or **Cancel** on the card."
        : 'I apologize, but I was unable to generate a response. Please try again.');

    // Parse for suggested actions (look for patterns like "[Action: ...]")
    const actionPattern = /\[Action:\s*([^\]]+)\]/g;
    const suggestedActions: { label: string; path: string }[] = [];
    const actionMap: Record<string, string> = {
      'check eligibility': '/patients',
      'view claims': '/claims',
      'view denied claims': '/claims',
      'view analytics': '/analytics',
      'view patients': '/patients',
      'add patient': '/patients',
      'view calendar': '/calendar',
      'view reports': '/reports',
      'view denial reasons': '/analytics',
      'create claim': '/claims',
      'view revenue': '/analytics',
      'view ar aging': '/analytics',
      'submit claim': '/claims',
      'check authorization': '/patients',
      'view settings': '/settings',
      'enable mfa': '/settings',
      'mcp setup': '/settings',
      'mcp setup guide': '/mcp-setup',
      'mcp integration': '/settings',
      'claude desktop': '/mcp-setup',
      'connect claude': '/mcp-setup',
    };

    let match;
    while ((match = actionPattern.exec(content)) !== null) {
      const actionLabel = match[1].trim();
      const actionLower = actionLabel.toLowerCase();
      for (const [key, path] of Object.entries(actionMap)) {
        if (actionLower.includes(key)) {
          suggestedActions.push({ label: actionLabel, path });
          break;
        }
      }
    }

    // Merge in navigate_user calls, deduped by path against anything the
    // [Action: ...] text convention already produced for the same turn.
    const mergedSuggestedActions = mergeSuggestedActions(suggestedActions, navigationActions);

    // Clean content of action tags for display
    let cleanContent = content.replace(/\[Action:\s*[^\]]+\]/g, '').trim();

    // Layer-2 trust safeguard: if Blanche claimed success in prose but didn't
    // actually call any mutation tool this turn, prepend a warning so the user
    // is told they may have been misled. `pendingProposals.length === 0` means
    // no mutation tool was invoked (mutation tool calls always queue a proposal).
    const augmented = augmentIfHallucinatedSuccess(cleanContent, pendingProposals.length, toolRounds);
    if (augmented !== cleanContent) {
      logger.warn('Blanche hallucinated-success detected; prepending warning', {
        practiceId,
        userId,
        originalLength: cleanContent.length,
      });
      cleanContent = augmented;
    }

    // Increment rate limit counter on successful response
    incrementPracticeUsage(practiceId);

    // Cache the response if it was a cacheable question and no tools were used
    const usedTools = toolRounds > 0;
    if (!usedTools && isCacheableQuestion(message)) {
      cacheResponse(cacheKey, cleanContent, mergedSuggestedActions);
    }

    // Log cache hit/miss for every turn so we can verify caching is actually
    // working in production. If cacheReadInputTokens stays at 0 over many
    // requests, a silent invalidator slipped into the prompt prefix — see
    // shared/prompt-caching.md for the audit checklist.
    const cacheReadInputTokens = (response.usage as any)?.cache_read_input_tokens || 0;
    const cacheCreationInputTokens = (response.usage as any)?.cache_creation_input_tokens || 0;
    logger.info('Blanche turn usage', {
      practiceId,
      userId,
      model: currentModel,
      inputTokens: response.usage?.input_tokens || 0,
      outputTokens: response.usage?.output_tokens || 0,
      cacheReadInputTokens,
      cacheCreationInputTokens,
      toolRounds,
    });

    // devices/browsers. We DO NOT trust the client-supplied
    // conversationHistory for persistence — a malicious or buggy client
    // could drop prior assistant refusals or inject fake turns, and once
    // saved that tampered history would become the canonical record served
    // back to every device. Instead we load the authoritative server-side
    // history, append the user's new message and Blanche's reply, and
    // write that back. (The model still receives the client-supplied
    // history for the current turn — that's a separate pre-existing
    // decision and a separate trust boundary.)
    //
    // Best-effort: a save failure must not break the chat response. Skip
    // when we don't have a userId, and also skip for the shared "Try Demo"
    // accounts (see persistConversation above).
    if (persistConversation) {
      try {
        const serverPrior = await storage.getBlancheConversation(userId!, practiceId);
        const updated = [
          ...serverPrior,
          { role: 'user' as const, content: message.trim() },
          { role: 'assistant' as const, content: cleanContent },
        ];
        // Cap at the last 200 messages — same intent as the localStorage cap.
        const trimmed = updated.slice(-200);
        await storage.saveBlancheConversation(userId!, practiceId, trimmed as any);
      } catch (persistErr) {
        logger.warn('Blanche conversation persist failed (non-fatal)', {
          error: persistErr instanceof Error ? persistErr.message : String(persistErr),
          userId,
          practiceId,
        });
      }
    }

    const responsePayload = {
      response: cleanContent,
      suggestedActions: mergedSuggestedActions,
      // Phase 4: deferred mutations awaiting user confirmation. Empty array
      // when Blanche didn't propose anything (or only did reads). Client
      // renders each as a Confirm/Cancel card; POSTs back to /api/ai/confirm-tool.
      proposals: pendingProposals,
      tokensUsed:
        (response.usage?.input_tokens || 0) +
        (response.usage?.output_tokens || 0) +
        cacheReadInputTokens +
        cacheCreationInputTokens,
      cacheReadInputTokens,
      cacheCreationInputTokens,
      model: currentModel,
    };
    if (wantStream) {
      // The streamed `delta` text was the model's raw output; `done` carries
      // the authoritative post-processed text (action tags stripped, any
      // hallucinated-success warning prepended) plus proposals/actions. The
      // client replaces the live text with responsePayload.response on done.
      sendEvent('done', responsePayload);
      res.end();
    } else {
      res.json(responsePayload);
    }
  } catch (error) {
    logger.error('AI assistant error', {
      error: error instanceof Error ? error.message : String(error),
    });

    // Classify the error into a status + body once, then deliver it via the
    // right channel: a normal JSON response if we haven't started streaming,
    // or an SSE `error` event if headers were already flushed (a streaming
    // turn that failed mid-flight — res.status().json() would throw here).
    let status = 500;
    let body: Record<string, unknown> = {
      message: 'An error occurred while processing your request. Please try again.',
    };
    if (error instanceof Error) {
      if (error.message.includes('401') || error.message.includes('authentication') || error.message.includes('api_key')) {
        status = 503;
        body = { message: 'The Claude API key appears to be invalid. Please check your configuration.', requiresConfig: true };
      } else if (error.message.includes('429') || error.message.includes('rate_limit')) {
        status = 429;
        body = { message: 'Too many requests to the AI service. Please wait a moment and try again.' };
      } else if (error.message.includes('overloaded') || error.message.includes('529')) {
        status = 503;
        body = { message: "Blanche is experiencing high demand right now. Please try again in a moment — it usually clears up within a minute or two!" };
      } else if (error.message.toLowerCase().includes('credit balance is too low')) {
        // Anthropic returns a 400 with this literal text when the org runs out
        // of API credits — surface it distinctly so the admin knows to top up
        // and the user understands it isn't a transient retry-able blip.
        status = 503;
        body = {
          message:
            "Blanche is temporarily unavailable — the AI provider account is out of credits. " +
            "Admin: please top up at https://console.anthropic.com/settings/billing. " +
            "Once credits land, Blanche will work again immediately (no redeploy needed).",
          requiresConfig: true,
        };
      }
    }

    if (res.headersSent) {
      try {
        res.write(`event: error\ndata: ${JSON.stringify(body)}\n\n`);
        res.end();
      } catch {
        /* socket already closed */
      }
    } else {
      res.status(status).json(body);
    }
  }
});

/**
 * POST /api/ai/confirm-tool — Phase 4 confirmation handler.
 *
 * Body: { proposalId: string, action: 'confirm' | 'cancel' }
 *
 * On 'confirm': validates the proposal belongs to this user + practice,
 * executes the deferred tool with its original args, returns the result.
 * On 'cancel': records the cancellation in the audit trail, returns ok.
 *
 * Proposals are single-use: the store removes them on take(). A double-click
 * on Confirm results in a 404 on the second call (treat as already executed).
 */
router.post('/confirm-tool', isAuthenticated, async (req: any, res: Response) => {
  try {
    const { proposalId, action } = req.body ?? {};
    if (typeof proposalId !== 'string' || !proposalId) {
      return res.status(400).json({ message: 'proposalId is required' });
    }
    if (action !== 'confirm' && action !== 'cancel') {
      return res.status(400).json({ message: "action must be 'confirm' or 'cancel'" });
    }

    const context = await getUserPracticeContext(req);
    if (!context) {
      return res.status(401).json({ message: 'Not authenticated' });
    }

    const proposal = await takeProposal(proposalId);
    if (!proposal) {
      return res.status(404).json({
        message: 'Proposal not found or expired. Ask Blanche to propose again.',
      });
    }

    // Cross-user / cross-practice protection. Even with a valid id, a user
    // from a different account/practice must not be able to execute someone
    // else's queued proposal.
    if (proposal.practiceId !== context.practiceId || proposal.userId !== context.userId) {
      logger.warn('Proposal owner mismatch — refused', {
        proposalId,
        proposalUserId: proposal.userId,
        proposalPracticeId: proposal.practiceId,
        callerUserId: context.userId,
        callerPracticeId: context.practiceId,
      });
      return res.status(404).json({ message: 'Proposal not found or expired.' });
    }

    if (action === 'cancel') {
      logger.info('Blanche proposal cancelled', {
        proposalId,
        toolName: proposal.toolName,
        userId: context.userId,
        practiceId: context.practiceId,
      });
      return res.json({ status: 'cancelled', proposalId });
    }

    // Execute the original tool with the original args. This is the same
    // executeTool() the chat endpoint would have run if confirmation weren't
    // required — same authorization model, same downstream side effects.
    logger.info('Blanche proposal confirmed — executing', {
      proposalId,
      toolName: proposal.toolName,
      userId: context.userId,
      practiceId: context.practiceId,
    });

    const toolResultJson = await executeTool(
      proposal.toolName,
      proposal.args,
      context.practiceId,
      context.userId,
      context.role,
    );

    let parsedResult: unknown = toolResultJson;
    try {
      parsedResult = JSON.parse(toolResultJson);
    } catch {
      // Some tools return non-JSON; surface the raw string in that case.
    }

    // Auto-continuation hook: tell the client to immediately send a hidden
    // follow-up message to /api/ai/assistant so Blanche can continue the
    // workflow (e.g. propose the next step in a multi-step intent, or just
    // say "anything else?" if nothing's left). Without this, multi-step
    // promises like "next I'll schedule the appointment" die silently after
    // the user clicks Confirm.
    //
    // The followup is wrapped in an "[Auto-continue]" sentinel so Blanche
    // (and the response augmenter) can recognize it as a system-generated
    // continuation, not a real user message — and the client hides it from
    // the rendered chat.
    const summarized = summarizeResultForBlanche(parsedResult);
    // Pull out an authoritative id/name pair the model MUST use verbatim. This
    // prevents the classic auto-continue bug where Blanche says "now I'll
    // schedule for Janet" and then passes the wrong patientId (often the most
    // recently mentioned demo patient) to create_appointment.
    const r = (parsedResult && typeof parsedResult === 'object') ? (parsedResult as any) : {};
    const newPatient = r.patient && typeof r.patient === 'object' ? r.patient : null;
    const newAppointment = r.appointment && typeof r.appointment === 'object' ? r.appointment : null;
    const idHints: string[] = [];
    if (newPatient && typeof newPatient.id === 'number') {
      const name = `${newPatient.firstName ?? ''} ${newPatient.lastName ?? ''}`.trim() || 'the patient';
      idHints.push(
        `AUTHORITATIVE IDS FROM THIS EXECUTION (use these EXACTLY, do not substitute):\n` +
        `  - ${name} → patientId = ${newPatient.id}\n` +
        `If the next step needs a patientId for ${name}, you MUST pass patientId=${newPatient.id}. Do NOT call search_patients first and do NOT reuse an id from earlier in the conversation.`
      );
    }
    if (newAppointment && typeof newAppointment.id === 'number') {
      idHints.push(
        `AUTHORITATIVE IDS FROM THIS EXECUTION (use these EXACTLY, do not substitute):\n` +
        `  - new appointment → appointmentId = ${newAppointment.id}`
      );
    }
    const autoContinue = {
      suggestedFollowup:
        `[Auto-continue / system note — not from the user]\n\n` +
        `The user just confirmed your proposed ${proposal.toolName} call. ` +
        `It executed with result: ${summarized}\n\n` +
        (idHints.length ? idHints.join('\n\n') + '\n\n' : '') +
        `INSTRUCTIONS:\n` +
        `1. Re-read the user's ORIGINAL request earlier in this conversation.\n` +
        `2. If their original request requires more mutations (e.g. they said "schedule a walk-in for Janet" — that's TWO steps: create patient + create appointment — and you've only done one), CALL THE NEXT TOOL NOW. Do not narrate "I'm proposing to..." without calling a tool. The tool call itself creates the Confirm card.\n` +
        `3. If the original request is fully complete, write a SHORT one-sentence acknowledgement ("Janet's set up and her 4 PM appointment is on the books — anything else?") and stop. Do NOT propose anything new just to be helpful.\n` +
        `4. Do NOT use enthusiasm openers ("Great!", "Perfect!", "Excellent!"). Start neutrally.\n` +
        `5. Do NOT say "Click Confirm below" unless you've actually called a tool in this turn.\n` +
        `6. When the next mutation needs an id for the entity you just created, use the AUTHORITATIVE IDS block above. Never guess or reuse an id from earlier patients/appointments mentioned in the conversation.\n\n` +
        `Remember: a Confirm card only appears for the user when you CALL A TOOL. Saying you're proposing without invoking the tool produces a misleading message with no card to click.`,
    };

    return res.json({
      status: 'confirmed',
      proposalId,
      toolName: proposal.toolName,
      summary: proposal.summary,
      result: parsedResult,
      autoContinue,
    });
  } catch (error) {
    logger.error('Blanche confirm-tool error', {
      error: error instanceof Error ? error.message : String(error),
    });
    return res.status(500).json({ message: 'Failed to process confirmation' });
  }
});

/**
 * Best-effort short summary of a tool-result for the auto-continue follow-up
 * message. Different tools return wildly different shapes — pick out the
 * most useful 1-2 fields and stringify, capping length so we don't shove
 * a giant JSON blob into Blanche's context.
 */
function summarizeResultForBlanche(result: unknown): string {
  if (!result || typeof result !== 'object') {
    return typeof result === 'string' ? result.slice(0, 200) : 'success';
  }
  const r = result as Record<string, any>;
  if (r.error) return `error: ${String(r.error).slice(0, 200)}`;
  if (r.success && r.message) return String(r.message).slice(0, 300);
  if (r.patient) return `patient ${r.patient.id} (${r.patient.firstName ?? ''} ${r.patient.lastName ?? ''}) created`.trim();
  if (r.id && r.message) return `id ${r.id}, ${String(r.message).slice(0, 200)}`;
  if (r.id) return `id ${r.id}`;
  if (r.message) return String(r.message).slice(0, 300);
  // Fallback: short JSON.
  const json = JSON.stringify(r);
  return json.length > 300 ? json.slice(0, 297) + '...' : json;
}

// GET /api/ai/conversation — load the saved Blanche chat history for the
// signed-in user in the current practice. Returns { messages: [...] } where
// each message is the shape the client renders (role, content, optional
// hidden/proposal). Empty array if there's no saved history yet.
router.get('/conversation', isAuthenticated, async (req: any, res: Response) => {
  try {
    const context = await getUserPracticeContext(req);
    if (!context?.userId || !context?.practiceId) {
      return res.json({ messages: [] });
    }
    // Demo users always start fresh — they share one DB userId across all
    // anonymous "Try Demo" visitors, so persisted history would leak between
    // them. Return empty so the client renders a clean slate.
    if (context.isDemoUser) {
      return res.json({ messages: [] });
    }
    const messages = await storage.getBlancheConversation(context.userId, context.practiceId);
    return res.json({ messages });
  } catch (error) {
    logger.error('Failed to load Blanche conversation', {
      error: error instanceof Error ? error.message : String(error),
    });
    return res.status(500).json({ message: 'Failed to load conversation.' });
  }
});

// DELETE /api/ai/conversation — wipe the saved Blanche chat history for the
// signed-in user (the "New Conversation" button).
router.delete('/conversation', isAuthenticated, async (req: any, res: Response) => {
  try {
    const context = await getUserPracticeContext(req);
    if (!context?.userId || !context?.practiceId) {
      return res.json({ ok: true });
    }
    // Demo users: nothing to clear in the persistence layer (we skip writes
    // for them), but always clear anyway in case stale data exists from
    // before this safeguard shipped.
    await storage.clearBlancheConversation(context.userId, context.practiceId);
    return res.json({ ok: true });
  } catch (error) {
    logger.error('Failed to clear Blanche conversation', {
      error: error instanceof Error ? error.message : String(error),
    });
    return res.status(500).json({ message: 'Failed to clear conversation.' });
  }
});

// GET /api/ai/assistant/status - Check if AI assistant is available
router.get('/assistant/status', (req, res) => {
  const available = isAiConfigured();
  res.json({
    available,
    message: available
      ? 'AI assistant is ready (powered by Claude).'
      : 'AI assistant requires ANTHROPIC_API_KEY (or AI_PROVIDER=bedrock) to be configured.',
  });
});

export default router;
