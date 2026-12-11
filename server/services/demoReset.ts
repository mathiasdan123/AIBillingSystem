/**
 * Resetting the demo practice.
 *
 * Two entry points share this file:
 *
 *   resetDemoPracticeData(practiceId)
 *     The reset behind POST /api/admin/reset-demo-data. It removes one demo
 *     practice's working data in the order below and re-seeds it. The steps,
 *     their order and what happens when a step fails are exactly what the
 *     route did before this file existed.
 *
 *   runNightlyDemoReset()
 *     Demo environment only. Returns the demo database to its seeded state:
 *     every row that belongs to a demo practice is removed, including the
 *     practice itself, along with accounts other than the demo sign-in
 *     accounts and every browser session; then the practice is seeded again
 *     by the same routine a first demo sign-in uses.
 *
 * The nightly reset never removes a practice that is not marked as a demo
 * practice. If one exists the reset refuses and changes nothing, the same
 * answer the start-up check gives, so that evidence is still there for the
 * next start.
 */
import type { PoolClient } from 'pg';
import { sql, type SQL } from 'drizzle-orm';
import { db, getPool } from '../db';
import logger from './logger';
import { ensureDemoPractice } from './demoPractice';
import {
  DEMO_DATABASE_HOST_ENV_VAR,
  assertDemoDatabase,
  canonicalHost,
  demoEnvironmentConfigProblems,
  isDemoEnvironment,
} from './demoEnvironment';

// ---------------------------------------------------------------------------
// The scoped reset used by the admin route
// ---------------------------------------------------------------------------

/** One practice's working data, children before parents. */
export const SCOPED_RESET_STEPS: ReadonlyArray<{ table: string; build: (practiceId: number) => SQL }> = [
  { table: 'claim_line_items', build: (practiceId) => sql`DELETE FROM claim_line_items WHERE claim_id IN (SELECT id FROM claims WHERE practice_id = ${practiceId})` },
  { table: 'claim_follow_ups', build: (practiceId) => sql`DELETE FROM claim_follow_ups WHERE claim_id IN (SELECT id FROM claims WHERE practice_id = ${practiceId})` },
  { table: 'claim_corrections', build: (practiceId) => sql`DELETE FROM claim_corrections WHERE claim_id IN (SELECT id FROM claims WHERE practice_id = ${practiceId})` },
  { table: 'claim_outcomes', build: (practiceId) => sql`DELETE FROM claim_outcomes WHERE claim_id IN (SELECT id FROM claims WHERE practice_id = ${practiceId})` },
  { table: 'claim_status_checks', build: (practiceId) => sql`DELETE FROM claim_status_checks WHERE claim_id IN (SELECT id FROM claims WHERE practice_id = ${practiceId})` },
  { table: 'appeal_outcomes', build: (practiceId) => sql`DELETE FROM appeal_outcomes WHERE appeal_id IN (SELECT id FROM appeals WHERE practice_id = ${practiceId})` },
  { table: 'appeals', build: (practiceId) => sql`DELETE FROM appeals WHERE practice_id = ${practiceId}` },
  { table: 'payment_postings', build: (practiceId) => sql`DELETE FROM payment_postings WHERE claim_id IN (SELECT id FROM claims WHERE practice_id = ${practiceId})` },
  { table: 'superbills', build: (practiceId) => sql`DELETE FROM superbills WHERE practice_id = ${practiceId}` },
  { table: 'eligibility_checks', build: (practiceId) => sql`DELETE FROM eligibility_checks WHERE patient_id IN (SELECT id FROM patients WHERE practice_id = ${practiceId})` },
  { table: 'eligibility_alerts', build: (practiceId) => sql`DELETE FROM eligibility_alerts WHERE patient_id IN (SELECT id FROM patients WHERE practice_id = ${practiceId})` },
  { table: 'soap_note_goal_progress', build: (practiceId) => sql`DELETE FROM soap_note_goal_progress WHERE soap_note_id IN (SELECT id FROM soap_notes WHERE session_id IN (SELECT id FROM treatment_sessions WHERE practice_id = ${practiceId}))` },
  { table: 'activity_progress_log', build: (practiceId) => sql`DELETE FROM activity_progress_log WHERE practice_id = ${practiceId}` },
  { table: 'soap_note_drafts', build: (practiceId) => sql`DELETE FROM soap_note_drafts WHERE practice_id = ${practiceId}` },
  { table: 'soap_notes', build: (practiceId) => sql`DELETE FROM soap_notes WHERE session_id IN (SELECT id FROM treatment_sessions WHERE practice_id = ${practiceId})` },
  { table: 'data_capture_events', build: (practiceId) => sql`DELETE FROM data_capture_events WHERE practice_id = ${practiceId}` },
  { table: 'goal_progress_notes', build: (practiceId) => sql`DELETE FROM goal_progress_notes WHERE goal_id IN (SELECT id FROM treatment_goals WHERE practice_id = ${practiceId})` },
  { table: 'treatment_objectives', build: (practiceId) => sql`DELETE FROM treatment_objectives WHERE goal_id IN (SELECT id FROM treatment_goals WHERE practice_id = ${practiceId})` },
  { table: 'treatment_interventions', build: (practiceId) => sql`DELETE FROM treatment_interventions WHERE treatment_plan_id IN (SELECT id FROM treatment_plans WHERE practice_id = ${practiceId})` },
  { table: 'treatment_goals', build: (practiceId) => sql`DELETE FROM treatment_goals WHERE practice_id = ${practiceId}` },
  { table: 'treatment_plans', build: (practiceId) => sql`DELETE FROM treatment_plans WHERE practice_id = ${practiceId}` },
  { table: 'payment_plan_installments', build: (practiceId) => sql`DELETE FROM payment_plan_installments WHERE payment_plan_id IN (SELECT id FROM payment_plans WHERE practice_id = ${practiceId})` },
  { table: 'payment_plans', build: (practiceId) => sql`DELETE FROM payment_plans WHERE practice_id = ${practiceId}` },
  { table: 'payment_transactions', build: (practiceId) => sql`DELETE FROM payment_transactions WHERE practice_id = ${practiceId}` },
  { table: 'patient_payments', build: (practiceId) => sql`DELETE FROM patient_payments WHERE practice_id = ${practiceId}` },
  { table: 'payments', build: (practiceId) => sql`DELETE FROM payments WHERE practice_id = ${practiceId}` },
  { table: 'invoices', build: (practiceId) => sql`DELETE FROM invoices WHERE practice_id = ${practiceId}` },
  { table: 'time_entries', build: (practiceId) => sql`DELETE FROM time_entries WHERE practice_id = ${practiceId}` },
  { table: 'remittance_line_items', build: (practiceId) => sql`DELETE FROM remittance_line_items WHERE remittance_id IN (SELECT id FROM remittance_advice WHERE practice_id = ${practiceId})` },
  { table: 'remittance_advice', build: (practiceId) => sql`DELETE FROM remittance_advice WHERE practice_id = ${practiceId}` },
  { table: 'expenses', build: (practiceId) => sql`DELETE FROM expenses WHERE practice_id = ${practiceId}` },
  { table: 'message_notifications', build: (practiceId) => sql`DELETE FROM message_notifications WHERE message_id IN (SELECT id FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE practice_id = ${practiceId}))` },
  { table: 'messages', build: (practiceId) => sql`DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE practice_id = ${practiceId})` },
  { table: 'conversations', build: (practiceId) => sql`DELETE FROM conversations WHERE practice_id = ${practiceId}` },
  { table: 'patient_documents', build: (practiceId) => sql`DELETE FROM patient_documents WHERE practice_id = ${practiceId}` },
  { table: 'patient_statements', build: (practiceId) => sql`DELETE FROM patient_statements WHERE practice_id = ${practiceId}` },
  { table: 'patient_consents', build: (practiceId) => sql`DELETE FROM patient_consents WHERE patient_id IN (SELECT id FROM patients WHERE practice_id = ${practiceId})` },
  { table: 'patient_assessments', build: (practiceId) => sql`DELETE FROM patient_assessments WHERE practice_id = ${practiceId}` },
  { table: 'assessment_schedules', build: (practiceId) => sql`DELETE FROM assessment_schedules WHERE practice_id = ${practiceId}` },
  { table: 'survey_responses', build: (practiceId) => sql`DELETE FROM survey_responses WHERE practice_id = ${practiceId}` },
  { table: 'survey_assignments', build: (practiceId) => sql`DELETE FROM survey_assignments WHERE practice_id = ${practiceId}` },
  { table: 'patient_portal_access', build: (practiceId) => sql`DELETE FROM patient_portal_access WHERE patient_id IN (SELECT id FROM patients WHERE practice_id = ${practiceId})` },
  { table: 'patient_insurance_authorizations', build: (practiceId) => sql`DELETE FROM patient_insurance_authorizations WHERE patient_id IN (SELECT id FROM patients WHERE practice_id = ${practiceId})` },
  { table: 'treatment_authorizations', build: (practiceId) => sql`DELETE FROM treatment_authorizations WHERE practice_id = ${practiceId}` },
  { table: 'patient_plan_documents', build: (practiceId) => sql`DELETE FROM patient_plan_documents WHERE patient_id IN (SELECT id FROM patients WHERE practice_id = ${practiceId})` },
  { table: 'patient_plan_benefits', build: (practiceId) => sql`DELETE FROM patient_plan_benefits WHERE patient_id IN (SELECT id FROM patients WHERE practice_id = ${practiceId})` },
  { table: 'patient_payment_methods', build: (practiceId) => sql`DELETE FROM patient_payment_methods WHERE patient_id IN (SELECT id FROM patients WHERE practice_id = ${practiceId})` },
  { table: 'patient_progress_notes', build: (practiceId) => sql`DELETE FROM patient_progress_notes WHERE practice_id = ${practiceId}` },
  { table: 'referral_communications', build: (practiceId) => sql`DELETE FROM referral_communications WHERE referral_id IN (SELECT id FROM referrals WHERE practice_id = ${practiceId})` },
  { table: 'referrals', build: (practiceId) => sql`DELETE FROM referrals WHERE practice_id = ${practiceId}` },
  { table: 'appointment_requests', build: (practiceId) => sql`DELETE FROM appointment_requests WHERE practice_id = ${practiceId}` },
  { table: 'online_bookings', build: (practiceId) => sql`DELETE FROM online_bookings WHERE practice_id = ${practiceId}` },
  { table: 'waitlist', build: (practiceId) => sql`DELETE FROM waitlist WHERE practice_id = ${practiceId}` },
  { table: 'review_requests', build: (practiceId) => sql`DELETE FROM review_requests WHERE practice_id = ${practiceId}` },
  { table: 'patient_feedback', build: (practiceId) => sql`DELETE FROM patient_feedback WHERE practice_id = ${practiceId}` },
  { table: 'appointments', build: (practiceId) => sql`DELETE FROM appointments WHERE practice_id = ${practiceId}` },
  { table: 'claims', build: (practiceId) => sql`DELETE FROM claims WHERE practice_id = ${practiceId}` },
  { table: 'treatment_sessions', build: (practiceId) => sql`DELETE FROM treatment_sessions WHERE practice_id = ${practiceId}` },
  { table: 'patients', build: (practiceId) => sql`DELETE FROM patients WHERE practice_id = ${practiceId}` },
];

export interface ScopedResetResult {
  deletedRows: number;
  /** Steps whose statement failed. The remaining steps still ran. */
  failedSteps: Array<{ table: string; message: string }>;
  reseededPracticeId: number;
}

/**
 * Remove one demo practice's working data, then re-seed the demo practice.
 * The caller has already established that practiceId is a demo practice.
 *
 * A step that fails is logged and recorded and the next step runs, as the
 * route always did; failedSteps tells the caller what did not run.
 */
export async function resetDemoPracticeData(practiceId: number): Promise<ScopedResetResult> {
  const patientCheck = await db.execute(sql`SELECT COUNT(*) as count FROM patients WHERE practice_id = ${practiceId}`);
  logger.warn(`Reset: found ${JSON.stringify(patientCheck.rows)} patients for practice ${practiceId}`);

  let deletedRows = 0;
  const failedSteps: ScopedResetResult['failedSteps'] = [];
  for (const step of SCOPED_RESET_STEPS) {
    try {
      const result = await db.execute(step.build(practiceId));
      const count = (result as any).rowCount ?? 0;
      if (count > 0) {
        logger.warn(`Reset: deleted ${count} from ${step.table}`);
        deletedRows += count;
      }
    } catch (err: any) {
      logger.warn(`Reset: error on ${step.table}: ${err.message}`);
      failedSteps.push({ table: step.table, message: String(err?.message ?? err) });
    }
  }

  // Re-seed through the demo practice's own routine, which only ever writes
  // to the demo practice and only seeds it when it is empty.
  const reseeded = await ensureDemoPractice();
  if (reseeded.id !== practiceId) {
    logger.warn('Demo data reset: re-seed ran for a different demo practice', {
      practiceId,
      reseededPracticeId: reseeded.id,
    });
  }
  return { deletedRows, failedSteps, reseededPracticeId: reseeded.id };
}

// ---------------------------------------------------------------------------
// The nightly reset (demo environment only)
// ---------------------------------------------------------------------------

/** Session-level advisory lock: one nightly reset at a time, across tasks. */
export const DEMO_RESET_LOCK_KEY = 918273646;
/** The lock ensureDemoPractice() holds while it seeds and repairs. Same number as there. */
export const DEMO_PRACTICE_LOCK_KEY = 918273645;

/**
 * The demo sign-in accounts. These rows survive a reset; their profile
 * fields are put back to these values and everything a visitor could have
 * set on them (second-factor enrolment, lockouts, tokens) is cleared.
 * Passwords are left alone: demo sign-in does not use one.
 */
export const DEMO_SIGN_IN_ACCOUNTS: ReadonlyArray<{ email: string; firstName: string; lastName: string; role: string }> = [
  { email: 'demo@therapybill.com', firstName: 'Demo', lastName: 'Admin', role: 'admin' },
  { email: 'reviewer1@demo.com', firstName: 'Reviewer', lastName: 'Demo', role: 'admin' },
  { email: 'reviewer2@demo.com', firstName: 'Reviewer', lastName: 'Two', role: 'admin' },
];
// The seeded therapist is not in this list: its id carries the practice id,
// so it is removed with the practice and created again by the seed.

const DEMO_PRACTICE_IDS = 'SELECT id FROM practices WHERE is_demo IS TRUE';

/**
 * Tables the nightly reset leaves untouched: shared reference data that is
 * not tied to a practice, and the audit log (which has no foreign keys).
 */
export const NIGHTLY_RESET_KEPT_TABLES: ReadonlyArray<string> = [
  'cpt_codes',
  'icd10_codes',
  'insurances',
  'cpt_code_equivalencies',
  'cpt_code_mappings',
  'insurance_billing_preferences',
  'insurance_billing_rules',
  'payer_crosswalk',
  'payer_integrations',
  'reimbursement_benchmarks',
  'audit_log',
];

/**
 * Everything else, children before parents. Each step removes the rows that
 * match `where`. In `users`, $1 is the list of accounts to keep.
 *
 * Rows are matched through the demo practices only, so a row that belongs
 * to any other practice is never touched. Where a table's practice column
 * can be empty: working records with no practice are removed too; shared
 * templates with no practice are kept.
 */
export const NIGHTLY_RESET_STEPS: ReadonlyArray<{ table: string; where: string }> = [
  { table: 'activity_progress_log', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'ai_learning_data', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'ai_model_insights', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'amendment_requests', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'appeal_outcomes', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'appointment_requests', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'assessment_schedules', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'authorization_audit_log', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'baa_records', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'billing_engine_periods', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'blanche_conversations', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'booking_settings', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'breach_incidents', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'claim_corrections', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'claim_events', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'claim_follow_ups', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'claim_line_items', where: `claim_id IN (SELECT id FROM claims WHERE practice_id IN (${DEMO_PRACTICE_IDS}))` },
  { table: 'claim_outcomes', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'claim_status_checks', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'compliance_checks', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'data_capture_events', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'deposit_exceptions', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'deposit_match_members', where: `match_id IN (SELECT id FROM deposit_matches WHERE practice_id IN (${DEMO_PRACTICE_IDS})) OR remittance_id IN (SELECT id FROM remittance_advice WHERE practice_id IN (${DEMO_PRACTICE_IDS}))` },
  { table: 'eligibility_alerts', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'eligibility_checks', where: `practice_id IS NULL OR practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'exercise_bank', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'expenses', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'fee_schedules', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'goal_progress_notes', where: `goal_id IN (SELECT id FROM treatment_goals WHERE practice_id IN (${DEMO_PRACTICE_IDS})) OR session_id IN (SELECT id FROM treatment_sessions WHERE practice_id IN (${DEMO_PRACTICE_IDS}))` },
  { table: 'goal_templates', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'google_reviews', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'initial_evaluations', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'insurance_data_cache', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'insurance_rates', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'intake_form_submissions', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'invites', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'invoices', where: `practice_id IS NULL OR practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'maintenance_windows', where: `practice_id IS NULL OR practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'mcp_api_keys', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'mcp_oauth_state', where: `TRUE` },
  { table: 'message_notifications', where: `message_id IN (SELECT id FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE practice_id IN (${DEMO_PRACTICE_IDS})))` },
  { table: 'metric_snapshots', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'notification_preferences', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'notification_templates', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'online_bookings', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'patient_assessments', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'patient_consents', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'patient_documents', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'patient_feedback', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'patient_payments', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'patient_plan_benefits', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'patient_portal_access', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'patient_progress_notes', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'payer_credentials', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'payer_enrollments', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'payer_rates', where: `contract_id IN (SELECT id FROM payer_contracts WHERE practice_id IN (${DEMO_PRACTICE_IDS}))` },
  { table: 'payer_search_cache', where: `TRUE` },
  { table: 'payment_plan_installments', where: `payment_plan_id IN (SELECT id FROM payment_plans WHERE practice_id IN (${DEMO_PRACTICE_IDS})) OR transaction_id IN (SELECT id FROM payment_transactions WHERE practice_id IN (${DEMO_PRACTICE_IDS}))` },
  { table: 'payment_postings', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'payments', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'pdms2_assessments', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'practice_cpt_rates', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'practice_payer_map', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'practice_payment_settings', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'progress_notes', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'provider_credentials', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'recovery_events', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'referral_communications', where: `referral_id IN (SELECT id FROM referrals WHERE practice_id IN (${DEMO_PRACTICE_IDS}))` },
  { table: 'reimbursement_optimizations', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'remittance_line_items', where: `claim_id IN (SELECT id FROM claims WHERE practice_id IN (${DEMO_PRACTICE_IDS})) OR remittance_id IN (SELECT id FROM remittance_advice WHERE practice_id IN (${DEMO_PRACTICE_IDS}))` },
  { table: 'saved_reports', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'sessions', where: `TRUE` },
  { table: 'soap_intervention_templates', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'soap_note_drafts', where: `practice_id IS NULL OR practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'soap_note_goal_progress', where: `goal_id IN (SELECT id FROM treatment_goals WHERE practice_id IN (${DEMO_PRACTICE_IDS})) OR soap_note_id IN (SELECT id FROM soap_notes WHERE session_id IN (SELECT id FROM treatment_sessions WHERE practice_id IN (${DEMO_PRACTICE_IDS})))` },
  { table: 'soap_note_templates', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'soap_save_operations', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'sso_configurations', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'superbills', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'support_ticket_replies', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'survey_responses', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'telehealth_sessions', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'telehealth_settings', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'therapist_availability', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'therapist_time_off', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'therapy_bank', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'time_entries', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'treatment_authorizations', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'treatment_interventions', where: `goal_id IN (SELECT id FROM treatment_goals WHERE practice_id IN (${DEMO_PRACTICE_IDS})) OR treatment_plan_id IN (SELECT id FROM treatment_plans WHERE practice_id IN (${DEMO_PRACTICE_IDS}))` },
  { table: 'treatment_objectives', where: `goal_id IN (SELECT id FROM treatment_goals WHERE practice_id IN (${DEMO_PRACTICE_IDS})) OR treatment_plan_id IN (SELECT id FROM treatment_plans WHERE practice_id IN (${DEMO_PRACTICE_IDS}))` },
  { table: 'user_locations', where: `location_id IN (SELECT id FROM practice_locations WHERE practice_id IN (${DEMO_PRACTICE_IDS}))` },
  { table: 'waitlist', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'webhook_endpoints', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'webhook_events', where: `TRUE` },
  { table: 'appeals', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'deposit_matches', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'intake_form_templates', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'messages', where: `conversation_id IN (SELECT id FROM conversations WHERE practice_id IN (${DEMO_PRACTICE_IDS}))` },
  { table: 'outcome_measure_templates', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'patient_insurance_authorizations', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'patient_plan_documents', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'payer_contracts', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'payment_plans', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'payment_transactions', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'referrals', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'remittance_advice', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'review_requests', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'soap_notes', where: `session_id IN (SELECT id FROM treatment_sessions WHERE practice_id IN (${DEMO_PRACTICE_IDS}))` },
  { table: 'support_tickets', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'survey_assignments', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'treatment_goals', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'appointments', where: `practice_id IS NULL OR practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'bank_transactions', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'claims', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'conversations', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'patient_payment_methods', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'patient_statements', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'referral_sources', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'survey_templates', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'treatment_plans', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'appointment_types', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'bank_accounts', where: `item_id IN (SELECT id FROM bank_items WHERE practice_id IN (${DEMO_PRACTICE_IDS}))` },
  { table: 'practice_locations', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'treatment_sessions', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'bank_items', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'patients', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'users', where: `(email IS NULL OR lower(email) <> ALL($1::text[])) AND (practice_id IS NULL OR practice_id IN (${DEMO_PRACTICE_IDS}))` },
  { table: 'practices', where: `is_demo IS TRUE` },
];

export type NightlyResetOutcome =
  /** Everything removed, the practice seeded again and checked. */
  | 'completed'
  /** Another reset holds the lock. Nothing was done by this call. */
  | 'skipped_already_running'
  /** A safety check said no. Nothing was changed. */
  | 'refused'
  /** Something failed while removing data. The transaction was rolled back: nothing was removed. */
  | 'failed_nothing_removed'
  /** Data was removed, but seeding or the final check failed. The demo practice may be missing or incomplete. */
  | 'failed_after_removal';

export interface NightlyResetResult {
  outcome: NightlyResetOutcome;
  /** Rows removed per table (only tables where something was removed). Empty unless removal was committed. */
  removed: Record<string, number>;
  removedTotal: number;
  /** Demo sign-in accounts that were kept and put back to their seeded values. */
  accountsKept: number;
  /** The seeded practice after a completed reset. */
  practiceId: number | null;
  /** Why, for every outcome other than completed. */
  reason: string | null;
}

class ResetRefused extends Error {}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The checks made again immediately before anything is removed, on the very
 * connection that will do the removing.
 */
async function assertStillDemoDatabase(client: PoolClient, env: NodeJS.ProcessEnv): Promise<void> {
  if (!isDemoEnvironment(env)) {
    throw new ResetRefused('the demo environment switch is off');
  }
  const problems = demoEnvironmentConfigProblems(env);
  if (problems.length > 0) {
    throw new ResetRefused(`the demo environment configuration is not valid: ${problems.join('; ')}`);
  }
  // The server this connection actually reached, not just what the setting says.
  const expectedHost = canonicalHost(String(env[DEMO_DATABASE_HOST_ENV_VAR] ?? ''));
  const connectedHost = canonicalHost(String((client as unknown as { host?: string }).host ?? ''));
  if (!expectedHost || !connectedHost || connectedHost !== expectedHost) {
    throw new ResetRefused('this connection is not to the demo database host');
  }
  try {
    await assertDemoDatabase((text) => client.query(text));
  } catch (error) {
    throw new ResetRefused(message(error));
  }
}

const RESTORE_ACCOUNT_SQL = `
  UPDATE users
     SET first_name = $2,
         last_name = $3,
         role = $4,
         practice_id = NULL,
         supervisor_id = NULL,
         requires_cosign = false,
         profile_image_url = NULL,
         credentials = NULL,
         license_number = NULL,
         license_expiration_date = NULL,
         npi_number = NULL,
         taxonomy_code = NULL,
         digital_signature = NULL,
         signature_uploaded_at = NULL,
         mfa_enabled = false,
         mfa_secret = NULL,
         mfa_backup_codes = NULL,
         email_verification_token = NULL,
         email_verification_expires = NULL,
         failed_login_attempts = 0,
         lockout_until = NULL,
         password_reset_token = NULL,
         password_reset_expires = NULL,
         sso_provider = NULL,
         sso_external_id = NULL,
         updated_at = NOW()
   WHERE lower(email) = $1`;

export interface NightlyResetOptions {
  env?: NodeJS.ProcessEnv;
  /** Seeds the demo practice. Replaceable in tests to exercise a failed seed. */
  reseed?: () => Promise<{ id: number }>;
  /** How long to wait for a demo sign-in that is seeding right now. */
  lockTimeoutMs?: number;
}

/**
 * Return the demo database to its seeded state. Safe to call at any time,
 * from any number of tasks at once, and again after a failure.
 *
 * It never throws: what happened is in the result, and anything other than
 * `completed` or `skipped_already_running` is a failure to be reported.
 */
export async function runNightlyDemoReset(options: NightlyResetOptions = {}): Promise<NightlyResetResult> {
  const env = options.env ?? process.env;
  const reseed = options.reseed ?? ensureDemoPractice;
  const result: NightlyResetResult = {
    outcome: 'refused',
    removed: {},
    removedTotal: 0,
    accountsKept: 0,
    practiceId: null,
    reason: null,
  };
  const finish = (outcome: NightlyResetOutcome, reason: string | null): NightlyResetResult => {
    result.outcome = outcome;
    result.reason = reason;
    return result;
  };

  // Before a connection is even opened.
  if (!isDemoEnvironment(env)) return finish('refused', 'the demo environment switch is off');

  let client: PoolClient;
  try {
    client = await (await getPool()).connect();
  } catch (error) {
    return finish('failed_nothing_removed', `could not connect to the database: ${message(error)}`);
  }

  let holdsResetLock = false;
  let connectionBroken = false;
  let removalCommitted = false;
  try {
    // 1. One reset at a time. The lock belongs to this connection, so a task
    //    that dies mid-reset gives it up when its connection closes.
    const lock = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [DEMO_RESET_LOCK_KEY]);
    holdsResetLock = lock.rows[0]?.locked === true;
    if (!holdsResetLock) return finish('skipped_already_running', 'another reset is in progress');

    // 2. Remove, in one transaction: all of it or none of it.
    const removed: Record<string, number> = {};
    let accountsKept = 0;
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '${Math.max(1, Math.floor(options.lockTimeoutMs ?? 60_000))}ms'`);
      // Wait out a demo sign-in that is seeding or repairing right now, and
      // keep the next one out until this transaction ends.
      await client.query('SELECT pg_advisory_xact_lock($1)', [DEMO_PRACTICE_LOCK_KEY]);
      // No practice can be added or re-marked while the check below is relied on.
      await client.query('LOCK TABLE practices IN SHARE ROW EXCLUSIVE MODE');
      await assertStillDemoDatabase(client, env);

      const keepEmails = DEMO_SIGN_IN_ACCOUNTS.map((account) => account.email.toLowerCase());
      // The kept accounts first: put back to their seeded values and detached
      // from the practice, which is about to be removed.
      for (const account of DEMO_SIGN_IN_ACCOUNTS) {
        const restored = await client.query(RESTORE_ACCOUNT_SQL, [
          account.email.toLowerCase(),
          account.firstName,
          account.lastName,
          account.role,
        ]);
        accountsKept += restored.rowCount ?? 0;
      }
      for (const step of NIGHTLY_RESET_STEPS) {
        const params = step.where.includes('$1') ? [keepEmails] : [];
        const outcome = await client.query(`DELETE FROM ${step.table} WHERE ${step.where}`, params);
        if (outcome.rowCount) removed[step.table] = outcome.rowCount;
      }
      await client.query('COMMIT');
      removalCommitted = true;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        connectionBroken = true; // closing the connection also ends the transaction
      }
      if (error instanceof ResetRefused) return finish('refused', error.message);
      return finish('failed_nothing_removed', `removal failed and was rolled back: ${message(error)}`);
    }
    result.removed = removed;
    result.removedTotal = Object.values(removed).reduce((sum, count) => sum + count, 0);
    result.accountsKept = accountsKept;

    // 3. Seed again, with the routine a first demo sign-in uses. This call is
    //    still under the reset lock, so a second reset cannot start under it.
    let practiceId: number;
    try {
      practiceId = (await reseed()).id;
    } catch (error) {
      return finish('failed_after_removal', `data was removed but seeding failed: ${message(error)}`);
    }

    // 4. Point the kept accounts at the new practice and check the result.
    try {
      await client.query('UPDATE users SET practice_id = $1, updated_at = NOW() WHERE lower(email) = ANY($2::text[])', [
        practiceId,
        DEMO_SIGN_IN_ACCOUNTS.map((account) => account.email.toLowerCase()),
      ]);
      const check = await client.query(
        `SELECT (SELECT count(*)::int FROM practices) AS practices,
                (SELECT count(*)::int FROM practices WHERE is_demo IS TRUE AND id = $1) AS seeded,
                (SELECT count(*)::int FROM patients WHERE practice_id = $1) AS patients,
                (SELECT count(*)::int FROM claims WHERE practice_id = $1) AS claims`,
        [practiceId],
      );
      const row = check.rows[0] ?? {};
      if (row.practices !== 1 || row.seeded !== 1 || !(row.patients > 0) || !(row.claims > 0)) {
        return finish(
          'failed_after_removal',
          `data was removed but the seeded practice did not pass its check (practices=${row.practices}, seeded=${row.seeded}, patients=${row.patients}, claims=${row.claims})`,
        );
      }
    } catch (error) {
      return finish('failed_after_removal', `data was removed and seeded, but the final check failed: ${message(error)}`);
    }

    result.practiceId = practiceId;
    return finish('completed', null);
  } catch (error) {
    connectionBroken = true;
    return finish(
      removalCommitted ? 'failed_after_removal' : 'failed_nothing_removed',
      `unexpected failure: ${message(error)}`,
    );
  } finally {
    if (holdsResetLock && !connectionBroken) {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [DEMO_RESET_LOCK_KEY]);
      } catch {
        connectionBroken = true;
      }
    }
    // A broken connection is closed, not reused: that is what frees its lock.
    client.release(connectionBroken ? true : undefined);
  }
}
