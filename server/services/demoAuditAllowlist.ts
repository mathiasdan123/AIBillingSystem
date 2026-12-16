/**
 * Demo environment only: what an audit row may contain.
 *
 * The demo is used by anonymous visitors, who type their own text (sign-in
 * addresses, names, notes) and whose network details would otherwise be
 * copied into audit rows that the nightly reset keeps. So in the demo
 * environment nothing a visitor supplied is ever stored. The row keeps only:
 *
 *   - fixed event labels (category, type, resource type), each a member of
 *     an explicit set of known labels below; any other value, however
 *     well-formed, is replaced with a fixed fallback, never stored;
 *   - the outcome (success or not);
 *   - what the server itself adds (row number, time, integrity hash).
 *
 * Everything else is dropped BEFORE the integrity hash is computed and the
 * row is inserted, so the hash covers exactly what is stored. The boundary is
 * the demo environment, not a practice: a failed sign-in, which has no
 * practice, is covered the same as any other event.
 *
 * Outside the demo environment the entry is returned unchanged, object for
 * object, so production audit records and hashing are exactly as before.
 */
import type { InsertAuditLog } from '@shared/schema';
import { isDemoEnvironment } from './demoEnvironment';

/** Stored in place of a label that is not in the known set. */
export const DEMO_AUDIT_UNLABELED = 'unlabeled';

const set = (labels: string): ReadonlySet<string> => new Set(labels.split(/\s+/).filter(Boolean));

// Every label the application's audit writers use today, taken from source.
// A new label must be added here on purpose; until then the demo stores
// 'unlabeled' for it, which is safe.
export const DEMO_AUDIT_CATEGORIES = set(`
  phi_access breach admin auth data_retention mcp_tool_call mcp_api_key
  eligibility_sweep data_export claim_status_reap claim system reporting
  payment messaging financial data_delete
`);
export const DEMO_AUDIT_EVENT_TYPES = set(`
  note_added update read denied notify delete create submitted data_accessed
  mfa_disable_self appeal_created login login_failed write voided view
  sweep_completed reopened reap_completed mfa_reset authorization_requested
  appeal_submitted appeal_resolved underpayment_recovered underpayment_detected
  mcp_api_key_revoked mcp_api_key_created link_clicked integrity_check export
  denial_risk_remediated denial_risk_flagged data_refreshed consent_given
  consent_denied authorization_sent authorization_revoked appeal_recovered
  unknown
  add_claim_line_item batch_eligibility_check billing_code_accuracy_review
  bulk_eligibility_by_filter cancel_appointment check_compliance_risk
  check_eligibility check_in_appointment check_out_appointment
  create_appointment create_appointment_self_pay_invoice
  create_initial_evaluation create_invoice create_patient delete_claim_line_item
  draft_underpayment_dispute generate_appeal_letter generate_soap_note
  get_appointments get_ar_aging get_claim_line_items get_claim_status
  get_collection_rate get_dashboard_stats get_era_summary get_initial_evaluation
  get_overdue_claims get_patient get_patient_evaluations get_patient_progress_notes
  get_prior_session_notes get_progress_note get_progress_note_cadence
  get_recovery_summary get_revenue_by_month list_cpt_codes
  list_notification_templates mark_no_show predict_denial_risk
  reschedule_appointment review_denied_claims review_underpayments
  search_patients search_payer send_appointment_reminder
  send_patient_payment_link session_end session_start sign_soap_note
  submit_claim suggest_appointment_slot suggest_claim_correction
  update_claim_line_item update_notification_template update_patient_insurance
  update_soap_draft verify_benefits
`);
export const DEMO_AUDIT_RESOURCE_TYPES = set(`
  breach_incident patient user patient_portal soap_note claim system practice
  mfa mcp_api_key auth amendment_request voice_recording treatment_session
  text_to_speech telehealth_join public_booking payment_transaction payment
  patient_rights patient_intake insurance hipaa_assessment export
  eligibility_sweep conversation consent compliance_dashboard compliance_check
  claim_status_reap breach_notification breach_dashboard baa audit_log appeal
  analytics ai_phi_processing admin
`);

const known = (allowed: ReadonlySet<string>, value: unknown): string | null =>
  typeof value === 'string' && allowed.has(value) ? value : null;

export function auditEntryForEnvironment(entry: InsertAuditLog, env: NodeJS.ProcessEnv = process.env): InsertAuditLog {
  if (!isDemoEnvironment(env)) return entry;
  return {
    eventCategory: known(DEMO_AUDIT_CATEGORIES, entry.eventCategory) ?? DEMO_AUDIT_UNLABELED,
    eventType: known(DEMO_AUDIT_EVENT_TYPES, entry.eventType) ?? DEMO_AUDIT_UNLABELED,
    resourceType: known(DEMO_AUDIT_RESOURCE_TYPES, entry.resourceType),
    resourceId: null,
    userId: null,
    practiceId: null,
    ipAddress: null,
    userAgent: null,
    details: null,
    success: entry.success ?? true,
  };
}

// ---------------------------------------------------------------------------
// authorization_audit_log
// ---------------------------------------------------------------------------

export const DEMO_AUTH_AUDIT_ACTOR_TYPES = set('user patient system');
export const DEMO_AUTH_AUDIT_EVENT_TYPES = set(`
  authorization_requested authorization_sent authorization_revoked
  authorization_expired link_clicked consent_given consent_denied
  data_accessed data_refreshed
`);

export class DemoAuditPracticeError extends Error {
  constructor() {
    super('Demo audit write refused: the practice is not a verified demo practice');
    this.name = 'DemoAuditPracticeError';
  }
}

/**
 * What a demo authorization audit row may contain: the practice (required by
 * the table, and only after the caller's practice is verified to be a demo
 * practice), fixed actor and event labels, the outcome. The server adds the
 * time and the row ID. Patient, authorization and actor identifiers, contact
 * details, addresses, user agents, details, scopes and error text are dropped.
 *
 * If the practice cannot be proven to be a demo practice the write is refused
 * (thrown), never skipped or faked. Outside the demo environment the entry is
 * returned unchanged and nothing is looked up.
 */
export async function authorizationAuditEntryForEnvironment(
  entry: any,
  isDemoPractice: (practiceId: number) => Promise<boolean>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<any> {
  if (!isDemoEnvironment(env)) return entry;
  const practiceId = entry?.practiceId;
  if (!Number.isInteger(practiceId) || practiceId <= 0) throw new DemoAuditPracticeError();
  let proven = false;
  try {
    proven = (await isDemoPractice(practiceId)) === true;
  } catch {
    proven = false;
  }
  if (!proven) throw new DemoAuditPracticeError();
  return {
    practiceId,
    actorType: known(DEMO_AUTH_AUDIT_ACTOR_TYPES, entry.actorType) ?? DEMO_AUDIT_UNLABELED,
    eventType: known(DEMO_AUTH_AUDIT_EVENT_TYPES, entry.eventType) ?? DEMO_AUDIT_UNLABELED,
    success: entry.success ?? true,
  };
}
