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
import pg from 'pg';
import type { Pool, PoolClient } from 'pg';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db, getPool } from '../db';
import logger from './logger';
import { ensureDemoPractice } from './demoPractice';
import { DEMO_ACCOUNTS, demoAccountBaselineRole } from './demoAccounts';
import { runWithDemoGateConnection } from './demoGateContext';
import {
  DEMO_DATABASE_HOST_ENV_VAR,
  DEMO_RESET_LEDGER_TABLE,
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
  // Prior authorization requests point at treatment_authorizations and patients, so they go first.
  { table: 'prior_auth_request_events', build: (practiceId) => sql`DELETE FROM prior_auth_request_events WHERE practice_id = ${practiceId}` },
  { table: 'prior_auth_requests', build: (practiceId) => sql`DELETE FROM prior_auth_requests WHERE practice_id = ${practiceId}` },
  { table: 'prior_auth_requirements', build: (practiceId) => sql`DELETE FROM prior_auth_requirements WHERE practice_id = ${practiceId}` },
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
 * The password goes back to the one the demo sign-in route creates the
 * account with.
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
  { table: 'prior_auth_request_events', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'prior_auth_requests', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
  { table: 'prior_auth_requirements', where: `practice_id IN (${DEMO_PRACTICE_IDS})` },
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

/** The nightly reset is due at this hour, in this zone, every calendar date. */
export const DEMO_RESET_TIMEZONE = 'America/New_York';
export const DEMO_RESET_HOUR = 3;
/**
 * How long after 03:00 a reset that has not happened yet may still remove
 * data. A task that starts, or a timer that fires, later than this reports
 * the reset as missed and removes nothing: a restart in the daytime never
 * wipes the demo under visitors.
 */
export const DEMO_RESET_CATCH_UP_MINUTES = 15;
export { DEMO_RESET_LEDGER_TABLE };

export type NightlyResetOutcome =
  /** This call removed the data, seeded the practice again and checked it. */
  | 'completed'
  /** The data had been removed earlier (by this or another task); this call only finished the seeding. Nothing was removed by this call. */
  | 'recovered'
  /** The ledger already shows the reset for this date as done. Nothing was done. */
  | 'already_completed'
  /** Nothing is due: it is before 03:00 and the previous date is accounted for, or no reset has ever run here. */
  | 'not_due'
  /** A reset, a manual reset or a sign-in held the gate for the whole wait. Nothing was done; try again shortly. */
  | 'skipped_busy'
  /** The reset for this date did not happen and it is now past the catch-up window. Nothing was removed. */
  | 'missed_window'
  /** A safety check said no. Nothing was changed. */
  | 'refused'
  /** Removal failed and was rolled back. Nothing was removed. */
  | 'failed_nothing_removed'
  /** The data is removed (the ledger says so) but seeding or the final check has not succeeded yet. The next call resumes it without removing anything. */
  | 'failed_after_removal'
  /** The commit's outcome is unknown and the ledger could not be read. Nothing more was attempted; the next call reads the ledger first. */
  | 'failed_unknown';

export interface NightlyResetResult {
  outcome: NightlyResetOutcome;
  /** The Eastern calendar date this call was about (YYYY-MM-DD), once known. */
  resetDate: string | null;
  /** True only when this call's own transaction removed data and committed. */
  removedByThisCall: boolean;
  /** Rows removed per table by this call. */
  removed: Record<string, number>;
  removedTotal: number;
  /** Demo sign-in accounts put back to their baseline by this call. */
  accountsKept: number;
  /** The seeded practice, when this call confirmed it. */
  practiceId: number | null;
  /** Why, for every outcome other than completed. Fixed wording and error codes only. */
  reason: string | null;
}

class ResetRefused extends Error {}

/**
 * What may be said about a failure. Database errors carry row values in
 * their text, and a seeding error can carry anything; only the error class,
 * the database's error code and the names of the table and constraint are
 * passed on.
 */
function describeFailure(error: unknown): string {
  const e = (error ?? {}) as { code?: unknown; table?: unknown; constraint?: unknown; name?: unknown };
  const parts: string[] = [];
  if (typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code)) parts.push(`code ${e.code}`);
  if (typeof e.table === 'string' && /^[a-z0-9_]+$/.test(e.table)) parts.push(`table ${e.table}`);
  if (typeof e.constraint === 'string' && /^[A-Za-z0-9_]+$/.test(e.constraint)) parts.push(`constraint ${e.constraint}`);
  if (parts.length === 0) parts.push(typeof e.name === 'string' && /^[A-Za-z]+$/.test(e.name) ? e.name : 'error');
  return parts.join(', ');
}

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
    // The guard's own wording: it names no row.
    throw new ResetRefused(error instanceof Error ? error.message : 'the demo database check failed');
  }
}

/**
 * The authentication baseline of a demo sign-in account: exactly what the
 * demo sign-in route creates. Everything a visitor could have changed on the
 * account is put back; the account itself, and so the demo sign-in, stays.
 */
const RESTORE_ACCOUNT_SQL = `
  UPDATE users
     SET first_name = $2,
         last_name = $3,
         role = $4,
         password_hash = $5,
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
         last_login_at = NULL,
         password_reset_token = NULL,
         password_reset_expires = NULL,
         sso_provider = NULL,
         sso_external_id = NULL,
         updated_at = NOW()
   WHERE lower(email) = $1`;

const KEPT_EMAILS = DEMO_SIGN_IN_ACCOUNTS.map((account) => account.email.toLowerCase());

// ---------------------------------------------------------------------------
// The gate: who may touch the demo practice at the same time
// ---------------------------------------------------------------------------

export type DemoGateMode = 'shared' | 'exclusive';

/**
 * Connections for the gate, apart from the application's pool.
 *
 * A gate holder keeps its connection for as long as it holds the gate, and
 * the work it does meanwhile (sign-in, storing a session, seeding) needs
 * connections of its own. If both came from one pool, enough callers
 * waiting at the gate could take every connection and leave none for the
 * work that would let any of them finish. So the gate has its own few
 * connections and never takes one from the application's pool, and nothing
 * holds an application connection while it waits for the gate.
 *
 * The gate is a lock held by one database connection, so the lock and
 * anything written on that same connection inside a transaction stand or
 * fall together: if the connection goes, the lock is freed and the
 * transaction is undone in the same moment. Destructive work under the gate
 * is therefore done on the gate's connection, in a transaction.
 *
 * Bounds, per task:
 *   - at most DEMO_GATE_CONNECTIONS callers are at or inside the gate; the
 *     rest wait in line, in order;
 *   - a caller waits at most `waitMs` in total (line + database lock) and
 *     is then told the gate is busy (`ran: false`);
 *   - a holder that has not finished after `maxHoldMs`, or whose connection
 *     is lost, has the gate taken away (see withDemoResetGate). Taking it
 *     away opens one short-lived connection to end the holder's database
 *     session: at most DEMO_GATE_CONNECTIONS of those at a time.
 */
export const DEMO_GATE_CONNECTIONS = 3;
export const DEMO_GATE_DEFAULT_WAIT_MS = 10_000;
export const DEMO_GATE_MAX_HOLD_MS = 60_000;
/** How long to wait for a holder's database session to be confirmed ended. */
const DEMO_GATE_STOP_CONFIRM_MS = 5_000;
/** How long to wait for a holder's own code to notice and return. */
const DEMO_GATE_SETTLE_MS = 5_000;

/**
 * The wait and hold limits, with optional overrides for an operator
 * (DEMO_GATE_WAIT_MS, DEMO_GATE_HOLD_MS; whole milliseconds, clamped).
 */
export function demoGateLimits(env: NodeJS.ProcessEnv = process.env): { waitMs: number; maxHoldMs: number } {
  const read = (name: string, fallback: number, min: number, max: number) => {
    const value = Number.parseInt(String(env[name] ?? ''), 10);
    return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
  };
  return {
    waitMs: read('DEMO_GATE_WAIT_MS', DEMO_GATE_DEFAULT_WAIT_MS, 100, 60_000),
    maxHoldMs: read('DEMO_GATE_HOLD_MS', DEMO_GATE_MAX_HOLD_MS, 100, 300_000),
  };
}

/**
 * The gate was taken away from its holder before the holder finished.
 *
 * `stopped` says whether the holder's database session was confirmed ended.
 * When it was, everything the holder had written on the gate's connection
 * and not committed has been undone, and nothing more can be written
 * there. When it was not, that is unknown, and the caller must not tell
 * anyone it is safe to try again.
 */
export class DemoGateRevoked extends Error {
  constructor(
    message: string,
    public readonly reason: 'hold_limit' | 'connection_lost',
    public readonly stopped: boolean,
  ) {
    super(message);
    this.name = 'DemoGateRevoked';
  }
}
export class DemoGateHoldExceeded extends DemoGateRevoked {
  constructor(stopped: boolean) {
    super('the demo reset gate was held for too long and has been taken away', 'hold_limit', stopped);
    this.name = 'DemoGateHoldExceeded';
  }
}
export class DemoGateLost extends DemoGateRevoked {
  constructor(stopped: boolean) {
    super('the connection holding the demo reset gate was lost', 'connection_lost', stopped);
    this.name = 'DemoGateLost';
  }
}

let gatePool: Pool | null = null;

async function getGatePool(): Promise<Pool> {
  if (gatePool) return gatePool;
  const appPool = await getPool();
  // Same database, same connection settings; only the size differs.
  const created: Pool = new pg.Pool({
    ...(appPool.options ?? {}),
    max: DEMO_GATE_CONNECTIONS,
    connectionTimeoutMillis: 0, // the wait is bounded by each caller's own deadline
    idleTimeoutMillis: 30_000,
    keepAlive: true,
  });
  // An idle connection dropped by the server must not take the process down.
  created.on('error', () => {});
  gatePool = created;
  return created;
}

/** For shutdown and tests: close the gate's connections. */
export async function closeDemoGatePool(): Promise<void> {
  const closing = gatePool;
  gatePool = null;
  if (closing) await closing.end().catch(() => {});
}

/** How many gate connections exist, are idle, and how many callers wait in line. */
export function demoGatePoolState(): { total: number; idle: number; waiting: number } {
  return gatePool
    ? { total: gatePool.totalCount, idle: gatePool.idleCount, waiting: gatePool.waitingCount }
    : { total: 0, idle: 0, waiting: 0 };
}

interface GateHold {
  client: PoolClient;
  /** True once the server has dropped this connection. */
  isLost: () => boolean;
  /** Resolves if the server drops this connection while it is held. */
  lost: Promise<void>;
  /**
   * End this connection's database session and wait until the database
   * confirms it is gone. That frees the gate and undoes whatever was
   * written here and not committed. False = could not be confirmed.
   */
  stop: () => Promise<boolean>;
  /** Give the gate up. `broken` closes the connection instead of reusing it. */
  release: (broken?: boolean) => Promise<void>;
}

/**
 * Take the gate, waiting at most `waitMs` altogether. null = busy. Throws
 * only when the database cannot be reached or answers with an error.
 */
async function acquireDemoGate(mode: DemoGateMode, waitMs: number): Promise<GateHold | null> {
  const deadline = Date.now() + Math.max(1, Math.floor(waitMs));
  const pool = await getGatePool();

  // 1. A place in line for one of the gate's connections.
  let timer: NodeJS.Timeout | undefined;
  const pending = pool.connect();
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(1, deadline - Date.now()));
  });
  let client: PoolClient | null;
  try {
    client = await Promise.race([pending, timedOut]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!client) {
    // Gave up waiting: hand the connection straight back when it arrives.
    pending.then((late) => late.release(), () => {});
    return null;
  }

  // 2. The database lock, for whatever is left of the wait.
  const lockFn = mode === 'shared' ? 'pg_advisory_lock_shared' : 'pg_advisory_lock';
  const unlockFn = mode === 'shared' ? 'pg_advisory_unlock_shared' : 'pg_advisory_unlock';
  let released = false;
  const held = client;
  // A connection the server drops while it is checked out reports that as
  // an 'error' event. With nobody listening that would take the process
  // down; here it marks the connection as lost and tells the holder.
  let lost = false;
  let signalLost: () => void = () => {};
  const lostSignal = new Promise<void>((resolve) => { signalLost = resolve; });
  const onLost = () => {
    lost = true;
    signalLost();
  };
  held.on('error', onLost);
  held.on('end', onLost);
  const release = async (broken = false): Promise<void> => {
    if (released) return;
    released = true;
    held.removeListener('error', onLost);
    held.removeListener('end', onLost);
    let close = broken || lost;
    if (!close) {
      try {
        await held.query(`SELECT ${unlockFn}($1)`, [DEMO_RESET_LOCK_KEY]);
        await held.query('RESET lock_timeout');
      } catch {
        close = true;
      }
    }
    if (close) held.on('error', () => {}); // a late error from a closing connection is not news
    // A closed connection gives up its locks; that is the fallback.
    held.release(close ? true : undefined);
  };
  let session: { pid: number; started: string };
  try {
    await held.query(`SET lock_timeout = '${Math.max(1, deadline - Date.now())}ms'`);
    await held.query(`SELECT ${lockFn}($1)`, [DEMO_RESET_LOCK_KEY]);
    // The wait limit was for the gate only; later locks on this connection
    // set their own.
    await held.query('RESET lock_timeout');
    // Which database session this is, exactly, so that it and no other can
    // be ended if the gate has to be taken away.
    const me = await held.query(
      'SELECT pid, backend_start::text AS started FROM pg_stat_activity WHERE pid = pg_backend_pid()',
    );
    session = { pid: Number(me.rows[0].pid), started: String(me.rows[0].started) };
  } catch (error) {
    released = true;
    held.removeListener('error', onLost);
    held.removeListener('end', onLost);
    if (lost) {
      held.release(true);
      throw error;
    }
    if ((error as { code?: string })?.code === '55P03') {
      await held.query('RESET lock_timeout').then(() => held.release(), () => held.release(true));
      return null;
    }
    held.release(true);
    throw error;
  }

  const stop = async (): Promise<boolean> => {
    // A connection of its own: the application pool may be the very thing
    // that is stuck, and the gate's connections may all be in use.
    const appPool = await getPool();
    const killer = new pg.Client({ ...(appPool.options ?? {}), connectionTimeoutMillis: DEMO_GATE_STOP_CONFIRM_MS });
    killer.on('error', () => {});
    const until = Date.now() + DEMO_GATE_STOP_CONFIRM_MS;
    try {
      await killer.connect();
      const same = 'pid = $1 AND backend_start = $2::timestamptz';
      await killer.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE ${same}`, [session.pid, session.started]);
      for (;;) {
        const alive = await killer.query(`SELECT 1 FROM pg_stat_activity WHERE ${same}`, [session.pid, session.started]);
        if (alive.rows.length === 0) return true;
        if (Date.now() >= until) return false;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } catch {
      return false;
    } finally {
      await killer.end().catch(() => {});
    }
  };
  return { client: held, isLost: () => lost, lost: lostSignal, stop, release };
}

/** What the work under the gate is given. */
export interface DemoGate {
  /** The gate's connection. Destructive work under the gate runs on it, in a transaction. */
  readonly client: PoolClient;
  /** False from the moment the gate is being taken away, or its connection is lost. */
  readonly held: boolean;
  /**
   * Ask the database, on the gate's connection, that the gate is still
   * held. Throws if it is not.
   */
  verify: () => Promise<void>;
  /**
   * Run when the gate is taken away, before it is given to anyone else.
   * For undoing what must not outlive the gate.
   */
  onRevoke: (fn: () => void | Promise<void>) => void;
  /**
   * The rest of this work removes nothing: stop the hold limit, so the
   * gate is kept until the work is done instead of being taken away from
   * work that is still writing.
   */
  clearHoldLimit: () => void;
}

/**
 * Run `fn` while holding the demo reset gate.
 *
 *   exclusive  the nightly reset and the manual reset: one at a time, and
 *              not while any sign-in is under way
 *   shared     a demo sign-in: any number together, never during a reset
 *
 * The gate is a database lock, so it is shared by every task and is given
 * up if the task dies. `ran: false` means the gate could not be had within
 * the wait; nothing was run.
 *
 * If `fn` runs past `maxHoldMs`, or the gate's connection is lost, the gate
 * is taken away, in this order:
 *   1. `gate.held` turns false and the onRevoke handlers run;
 *   2. the gate connection's database session is ended and that is
 *      confirmed with the database, which undoes anything uncommitted
 *      written on it and makes further writes on it impossible;
 *   3. `fn` is given a short time to notice and return;
 *   4. only then is the connection let go and DemoGateRevoked thrown.
 * Nobody else can take the gate before step 2 has happened, because the
 * lock lives exactly as long as that database session.
 */
export async function withDemoResetGate<T>(
  mode: DemoGateMode,
  fn: (gate: DemoGate) => Promise<T>,
  options: { waitMs?: number; maxHoldMs?: number } = {},
): Promise<{ ran: true; value: T } | { ran: false }> {
  const limits = demoGateLimits();
  const hold = await acquireDemoGate(mode, options.waitMs ?? limits.waitMs);
  if (!hold) return { ran: false };

  let held = true;
  const revokeHandlers: Array<() => void | Promise<void>> = [];
  let limitTimer: NodeJS.Timeout | undefined;
  let limitReached: () => void = () => {};
  const limit = new Promise<'limit'>((resolve) => { limitReached = () => resolve('limit'); });
  const gate: DemoGate = {
    client: hold.client,
    get held() {
      return held && !hold.isLost();
    },
    verify: async () => {
      if (!held || hold.isLost()) throw new DemoGateLost(false);
      try {
        await hold.client.query('SELECT 1');
      } catch {
        throw new DemoGateLost(false);
      }
      if (!held || hold.isLost()) throw new DemoGateLost(false);
    },
    onRevoke: (handler) => { revokeHandlers.push(handler); },
    clearHoldLimit: () => {
      if (limitTimer) clearTimeout(limitTimer);
      limitTimer = undefined;
    },
  };
  limitTimer = setTimeout(limitReached, Math.max(1, Math.floor(options.maxHoldMs ?? limits.maxHoldMs)));

  type Settled = { ok: true; value: T } | { ok: false; error: unknown };
  const work: Promise<Settled> = runWithDemoGateConnection(hold.client, () => fn(gate)).then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, error }),
  );

  /** Take the gate away. Returns whether the database session was confirmed ended. */
  const revoke = async (): Promise<boolean> => {
    held = false;
    for (const handler of revokeHandlers) {
      try {
        await handler();
      } catch {
        // one handler failing must not stop the others or the stop below
      }
    }
    const stopped = await hold.stop();
    // The holder's statements on the gate connection now fail; give its own
    // code a moment to see that and return.
    await Promise.race([work, new Promise((resolve) => setTimeout(resolve, DEMO_GATE_SETTLE_MS))]);
    await hold.release(true);
    return stopped;
  };

  let first: Settled | 'limit' | 'lost';
  try {
    first = await Promise.race([work, limit, hold.lost.then(() => 'lost' as const)]);
  } finally {
    gate.clearHoldLimit();
  }
  if (first === 'limit') throw new DemoGateHoldExceeded(await revoke());
  if (first === 'lost' || hold.isLost()) throw new DemoGateLost(await revoke());
  if (!first.ok) {
    // The work failed. If that is because the gate's connection is no longer
    // usable, treat it as lost, not as an ordinary failure.
    held = false;
    // Whatever it left open on the gate's connection is undone first.
    const alive = await hold.client.query('ROLLBACK').then(() => hold.client.query('SELECT 1')).then(() => true, () => false);
    if (!alive) throw new DemoGateLost(await revoke());
    await hold.release();
    throw first.error;
  }
  held = false;
  await hold.release();
  return { ran: true, value: first.value };
}

/**
 * The number that changes every time a nightly reset removes the data. A
 * browser session is stamped with it when it is first stored and is only
 * honoured while the number is unchanged (server/services/demoSessionStore.ts).
 */
export async function readDemoResetEpoch(): Promise<number> {
  const result = await (await getPool()).query(`SELECT COALESCE(max(id), 0)::int AS epoch FROM ${DEMO_RESET_LEDGER_TABLE}`);
  return Number(result.rows[0]?.epoch ?? 0);
}

// ---------------------------------------------------------------------------
// The manual reset, in the demo environment
// ---------------------------------------------------------------------------

export type GatedManualResetResult =
  /** Removed and seeded again. */
  | { kind: 'reset'; outcome: ScopedResetResult }
  /** The practice is gone or is no longer a demo practice: nothing was done. */
  | { kind: 'replaced' }
  /** The gate could not be had in time: nothing was done. */
  | { kind: 'busy' }
  /**
   * The gate was taken away during the removal. `undone: true` means the
   * database confirmed the removal's session ended before it committed, so
   * nothing was removed and nothing can still be removed. `undone: false`
   * means that could not be confirmed.
   */
  | { kind: 'stopped'; undone: boolean }
  /** The removal was committed, and seeding again did not finish. */
  | { kind: 'incomplete' };

const scopedDialect = new PgDialect();

/**
 * The manual reset as the demo environment runs it: under the gate, with
 * every removal on the gate's own connection inside one transaction.
 *
 * That ties the removal to the gate. If the gate's connection is lost, or
 * the gate is taken away because the removal ran too long (a statement
 * waiting on someone else's lock, say), the same database session that held
 * the gate held the transaction: it ends, the removal is undone, and no
 * statement of it can run afterwards. Nobody else gets the gate before
 * that has happened.
 *
 * Seeding again comes after the commit and removes nothing, so from there
 * the hold limit no longer applies: the gate is kept until seeding is done.
 *
 * Outside the demo environment the manual reset does not come here; it runs
 * resetDemoPracticeData() as it always has.
 */
export async function runGatedDemoPracticeReset(
  practiceId: number,
  options: { waitMs?: number; maxHoldMs?: number } = {},
): Promise<GatedManualResetResult> {
  const state: { phase: 'removing' | 'committing' | 'seeding' } = { phase: 'removing' };
  try {
    const gated = await withDemoResetGate<GatedManualResetResult>(
      'exclusive',
      async (gate) => {
        const client = gate.client;
        let deletedRows = 0;
        const failedSteps: ScopedResetResult['failedSteps'] = [];
        await client.query('BEGIN');
        try {
          // Still there, and still a demo practice, now that the gate is held.
          const current = await client.query('SELECT is_demo FROM practices WHERE id = $1 FOR UPDATE', [practiceId]);
          if (current.rows[0]?.is_demo !== true) {
            await client.query('ROLLBACK');
            return { kind: 'replaced' };
          }
          for (const step of SCOPED_RESET_STEPS) {
            const statement = scopedDialect.sqlToQuery(step.build(practiceId));
            await client.query('SAVEPOINT reset_step');
            try {
              const outcome = await client.query(statement.sql, statement.params as unknown[]);
              const count = outcome.rowCount ?? 0;
              if (count > 0) {
                logger.warn(`Reset: deleted ${count} from ${step.table}`);
                deletedRows += count;
              }
            } catch (error) {
              // A step that fails is recorded and the next one runs, as
              // always. A connection that is gone is not a failed step.
              if (!gate.held) throw error;
              await client.query('ROLLBACK TO SAVEPOINT reset_step');
              logger.warn(`Reset: error on ${step.table}`, { failure: describeFailure(error) });
              failedSteps.push({ table: step.table, message: describeFailure(error) });
            }
            await client.query('RELEASE SAVEPOINT reset_step');
          }
          state.phase = 'committing';
          await client.query('COMMIT');
        } catch (error) {
          if (state.phase === 'removing') await client.query('ROLLBACK').catch(() => {});
          throw error;
        }
        state.phase = 'seeding';
        gate.clearHoldLimit();
        const reseeded = await ensureDemoPractice();
        if (reseeded.id !== practiceId) {
          logger.warn('Demo data reset: re-seed ran for a different demo practice', { practiceId, reseededPracticeId: reseeded.id });
        }
        return { kind: 'reset', outcome: { deletedRows, failedSteps, reseededPracticeId: reseeded.id } };
      },
      options,
    );
    return gated.ran ? gated.value : { kind: 'busy' };
  } catch (error) {
    if (!(error instanceof DemoGateRevoked)) throw error;
    if (state.phase === 'seeding') return { kind: 'incomplete' };
    // During the commit itself the outcome cannot be known from here.
    return { kind: 'stopped', undone: state.phase === 'removing' && error.stopped };
  }
}

// ---------------------------------------------------------------------------
// The nightly reset
// ---------------------------------------------------------------------------

export interface NightlyResetOptions {
  env?: NodeJS.ProcessEnv;
  /** Seeds the demo practice. Replaceable in tests to exercise a failed seed. */
  reseed?: () => Promise<{ id: number }>;
  /** How long to wait for the gate and for row locks. */
  lockTimeoutMs?: number;
  /** Tests only: the instant to treat as now. Otherwise the database's clock, which every task shares. */
  now?: Date | (() => Date);
  /** Tests only: ends the removal transaction. Replaceable to exercise a commit whose outcome is not known. */
  commit?: (client: PoolClient) => Promise<void>;
}

interface LedgerRow {
  id: number;
  reset_date: string;
  status: string;
  removed_rows: number;
}

const LEDGER_COLUMNS = "id, to_char(reset_date, 'YYYY-MM-DD') AS reset_date, status, removed_rows";

/**
 * Bring the demo database to its seeded state once per Eastern calendar
 * date. Safe to call at any time, from any number of tasks at once, after a
 * crash, and again after any failure: what has already happened is read
 * from the ledger, never assumed.
 *
 * It never throws. Anything other than completed, recovered,
 * already_completed, not_due or skipped_busy is a failure to be reported.
 */
export async function runNightlyDemoReset(options: NightlyResetOptions = {}): Promise<NightlyResetResult> {
  const env = options.env ?? process.env;
  const reseed = options.reseed ?? ensureDemoPractice;
  const waitMs = Math.max(1, Math.floor(options.lockTimeoutMs ?? 15_000));
  const commit = options.commit ?? (async (c: PoolClient) => void (await c.query('COMMIT')));
  const result: NightlyResetResult = {
    outcome: 'refused',
    resetDate: null,
    removedByThisCall: false,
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

  // 1. The gate. One reset at a time, and none while a sign-in or a manual
  //    reset is under way. It is held on one of the gate's own connections
  //    (never the application pool's), and the removal runs on that same
  //    connection, so a task that dies gives up both together.
  let hold: GateHold | null;
  try {
    hold = await acquireDemoGate('exclusive', waitMs);
  } catch (error) {
    return finish('failed_nothing_removed', `could not connect to the database (${describeFailure(error)})`);
  }
  if (!hold) return finish('skipped_busy', 'the demo was busy (a reset or a sign-in) for the whole wait');
  const client = hold.client;

  let connectionBroken = false;
  let inTransaction = false;
  try {
    // Locks taken during the removal wait this long for writers in flight.
    await client.query(`SET lock_timeout = '${waitMs}ms'`);
    // 2. The ledger must be there. Without it "once a day" cannot be kept,
    //    so nothing is removed.
    const ledger = await client.query('SELECT to_regclass($1) IS NOT NULL AS present', [DEMO_RESET_LEDGER_TABLE]);
    if (ledger.rows[0]?.present !== true) {
      return finish('refused', 'the reset ledger table is missing; run the demo schema push');
    }

    // 3. What date and time it is in the Eastern zone, by one clock: the
    //    database's, read afresh each time it is asked (clock_timestamp(),
    //    not now(), which inside a transaction is the time it began).
    const readClock = async () => {
      const instant = typeof options.now === 'function' ? options.now() : options.now;
      const read = await client.query(
        `SELECT to_char(l, 'YYYY-MM-DD') AS today,
                to_char(l - interval '1 day', 'YYYY-MM-DD') AS yesterday,
                (l::time < make_time($2, 0, 0)) AS before_due,
                (l::time >= make_time($2, 0, 0) AND l::time < make_time($2, 0, 0) + make_interval(mins => $3)) AS in_window
           FROM (SELECT COALESCE($1::timestamptz, clock_timestamp()) AT TIME ZONE '${DEMO_RESET_TIMEZONE}' AS l) clock`,
        [instant ? instant.toISOString() : null, DEMO_RESET_HOUR, DEMO_RESET_CATCH_UP_MINUTES],
      );
      return read.rows[0] as { today: string; yesterday: string; before_due: boolean; in_window: boolean };
    };
    const clock = { rows: [await readClock()] };
    const { today, yesterday, before_due: beforeDue, in_window: inWindow } = clock.rows[0];
    result.resetDate = today;

    /** Seed, re-bind the kept accounts, check, and only then mark the ledger. */
    const finishSeeding = async (): Promise<string | null> => {
      const fail = async (code: string, detail: string) => {
        await client
          .query(`UPDATE ${DEMO_RESET_LEDGER_TABLE} SET recovery_attempts = recovery_attempts + 1, last_failure = $1 WHERE status = 'removed'`, [code])
          .catch(() => {});
        return detail;
      };
      let practiceId: number;
      try {
        practiceId = (await runWithDemoGateConnection(client, () => reseed())).id;
      } catch (error) {
        return fail('seed_failed', `seeding failed (${describeFailure(error)})`);
      }
      try {
        await client.query('UPDATE users SET practice_id = $1, updated_at = NOW() WHERE lower(email) = ANY($2::text[])', [practiceId, KEPT_EMAILS]);
        const check = await client.query(
          `SELECT (SELECT count(*)::int FROM practices) AS practices,
                  (SELECT count(*)::int FROM practices WHERE is_demo IS TRUE AND id = $1) AS seeded,
                  (SELECT count(*)::int FROM patients WHERE practice_id = $1) AS patients,
                  (SELECT count(*)::int FROM claims WHERE practice_id = $1) AS claims`,
          [practiceId],
        );
        const row = check.rows[0] ?? {};
        if (row.practices !== 1 || row.seeded !== 1 || !(row.patients > 0) || !(row.claims > 0)) {
          return fail(
            'check_failed',
            `the seeded practice did not pass its check (practices=${row.practices}, seeded=${row.seeded}, patients=${row.patients}, claims=${row.claims})`,
          );
        }
        await client.query(
          `UPDATE ${DEMO_RESET_LEDGER_TABLE} SET status = 'completed', completed_at = now(), seeded_practice_ref = $1, last_failure = NULL WHERE status = 'removed'`,
          [practiceId],
        );
      } catch (error) {
        return fail('check_failed', `the final check failed (${describeFailure(error)})`);
      }
      result.practiceId = practiceId;
      return null;
    };

    // 4. A reset whose removal committed but whose seeding did not finish
    //    (this date or an earlier one): finish it. Nothing is removed here,
    //    at any time of day.
    const unfinished = await client.query<LedgerRow>(`SELECT ${LEDGER_COLUMNS} FROM ${DEMO_RESET_LEDGER_TABLE} WHERE status = 'removed' ORDER BY reset_date`);
    if (unfinished.rows.length > 0) {
      const problem = await finishSeeding();
      if (problem) return finish('failed_after_removal', `data was removed earlier and is still not seeded: ${problem}`);
      if (unfinished.rows.some((row) => row.reset_date === today)) {
        return finish('recovered', 'the data had already been removed for this date; seeding was finished without removing anything');
      }
    }

    // 5. Has this date's reset been done?
    const done = await client.query<LedgerRow>(`SELECT ${LEDGER_COLUMNS} FROM ${DEMO_RESET_LEDGER_TABLE} WHERE reset_date = $1::date`, [today]);
    if (done.rows.length > 0) return finish('already_completed', 'the reset for this date is already recorded');

    if (!inWindow) {
      if (beforeDue) {
        // Before today's 03:00: the question is whether yesterday's ran.
        const previous = await client.query(`SELECT 1 FROM ${DEMO_RESET_LEDGER_TABLE} WHERE reset_date = $1::date`, [yesterday]);
        if (previous.rows.length > 0) return finish('not_due', 'the next reset is due at 03:00 Eastern');
        // A ledger with nothing in it has no earlier reset to have missed.
        const any = await client.query(`SELECT 1 FROM ${DEMO_RESET_LEDGER_TABLE} LIMIT 1`);
        if (any.rows.length === 0) return finish('not_due', 'no reset has run here yet; the first is due at 03:00 Eastern');
        result.resetDate = yesterday;
        return finish('missed_window', `the reset for ${yesterday} did not run; nothing was removed`);
      }
      // Past today's window with no record for today: missed, whatever the
      // ledger holds, including nothing at all. A late start never removes.
      return finish('missed_window', `the reset for ${today} did not run within ${DEMO_RESET_CATCH_UP_MINUTES} minutes of 03:00 Eastern; nothing was removed`);
    }

    // 6. Remove, and record that it was removed, in one transaction: both or
    //    neither.
    const passwordHashes = new Map<string, string>();
    try {
      const { hashPassword } = await import('./passwordService');
      for (const account of DEMO_SIGN_IN_ACCOUNTS) {
        passwordHashes.set(account.email, await hashPassword(DEMO_ACCOUNTS[account.email].password));
      }
    } catch (error) {
      return finish('failed_nothing_removed', `could not prepare the account baseline (${describeFailure(error)})`);
    }

    const removed: Record<string, number> = {};
    let accountsKept = 0;
    let commitAttempted = false;
    try {
      await client.query('BEGIN');
      inTransaction = true;
      // Wait out a demo sign-in that is seeding or repairing right now, and
      // keep the next one out until this transaction ends.
      await client.query('SELECT pg_advisory_xact_lock($1)', [DEMO_PRACTICE_LOCK_KEY]);
      // No practice can be added or re-marked while the check below is relied on.
      await client.query('LOCK TABLE practices IN SHARE ROW EXCLUSIVE MODE');
      // Requests already in flight: wait for any that is writing under these
      // rows, and make any that tries from now on wait for this transaction
      // (it then finds the row gone and fails, instead of slipping a row in).
      await client.query('SELECT id FROM practices WHERE is_demo IS TRUE ORDER BY id FOR UPDATE');
      await client.query(`SELECT id FROM users WHERE practice_id IS NULL OR practice_id IN (${DEMO_PRACTICE_IDS}) ORDER BY id FOR UPDATE`);
      await assertStillDemoDatabase(client, env);

      // Every lock this removal needs is now held, and getting them may have
      // meant waiting. Look at the clock again, now, before anything is
      // claimed or removed: if the window has closed in the meantime (or
      // the date has changed), this reset was missed.
      const atClaim = await readClock();
      if (!atClaim.in_window || atClaim.today !== today) {
        await client.query('ROLLBACK');
        inTransaction = false;
        return finish(
          'missed_window',
          `the reset for ${today} was still waiting for other work when its window closed (${DEMO_RESET_CATCH_UP_MINUTES} minutes after 03:00 Eastern); nothing was removed`,
        );
      }

      const claimed = await client.query(
        `INSERT INTO ${DEMO_RESET_LEDGER_TABLE} (reset_date, status, removed_at) VALUES ($1::date, 'removed', now())
         ON CONFLICT (reset_date) DO NOTHING RETURNING id`,
        [today],
      );
      if (claimed.rows.length === 0) {
        await client.query('ROLLBACK');
        inTransaction = false;
        return finish('already_completed', 'the reset for this date is already recorded');
      }

      // The kept accounts first: back to their baseline and detached from
      // the practice, which is about to be removed.
      for (const account of DEMO_SIGN_IN_ACCOUNTS) {
        const restored = await client.query(RESTORE_ACCOUNT_SQL, [
          account.email.toLowerCase(),
          account.firstName,
          account.lastName,
          // The same baseline the demo sign-in creates the account with.
          demoAccountBaselineRole(account.email, isDemoEnvironment()),
          passwordHashes.get(account.email),
        ]);
        accountsKept += restored.rowCount ?? 0;
      }
      for (const step of NIGHTLY_RESET_STEPS) {
        const params = step.where.includes('$1') ? [KEPT_EMAILS] : [];
        const outcome = await client.query(`DELETE FROM ${step.table} WHERE ${step.where}`, params);
        if (outcome.rowCount) removed[step.table] = outcome.rowCount;
      }
      const total = Object.values(removed).reduce((sum, count) => sum + count, 0);
      await client.query(`UPDATE ${DEMO_RESET_LEDGER_TABLE} SET removed_rows = $2 WHERE id = $1`, [claimed.rows[0].id, total]);
      commitAttempted = true;
      await commit(client);
      inTransaction = false;
    } catch (error) {
      if (commitAttempted) {
        // The commit was sent and something went wrong: it may or may not
        // have taken effect. The ledger row was part of that transaction,
        // so the ledger is the answer. Ask on a fresh connection.
        connectionBroken = true;
        inTransaction = false;
        try {
          const row = await (await getPool()).query(`SELECT 1 FROM ${DEMO_RESET_LEDGER_TABLE} WHERE reset_date = $1::date`, [today]);
          if (row.rows.length === 0) {
            return finish('failed_nothing_removed', `the removal did not commit (${describeFailure(error)}); nothing was removed`);
          }
          return finish(
            'failed_after_removal',
            'the commit reported a failure but the ledger shows the removal committed; seeding will be finished by the next run without removing anything',
          );
        } catch (lookupError) {
          return finish('failed_unknown', `the commit's outcome is unknown and the ledger could not be read (${describeFailure(lookupError)}); the next run reads the ledger first`);
        }
      }
      if (inTransaction) {
        try {
          await client.query('ROLLBACK');
        } catch {
          connectionBroken = true; // closing the connection also ends the transaction
        }
        inTransaction = false;
      }
      if (error instanceof ResetRefused) return finish('refused', error.message);
      return finish('failed_nothing_removed', `removal failed and was rolled back (${describeFailure(error)})`);
    }
    result.removedByThisCall = true;
    result.removed = removed;
    result.removedTotal = Object.values(removed).reduce((sum, count) => sum + count, 0);
    result.accountsKept = accountsKept;

    // 7. Seed again, still under the gate.
    const problem = await finishSeeding();
    if (problem) return finish('failed_after_removal', `data was removed but ${problem}`);
    return finish('completed', null);
  } catch (error) {
    connectionBroken = true;
    return finish(
      result.removedByThisCall ? 'failed_after_removal' : 'failed_nothing_removed',
      `unexpected failure (${describeFailure(error)})`,
    );
  } finally {
    // A broken connection is closed, not reused: that is what frees its lock.
    await hold.release(connectionBroken);
  }
}
