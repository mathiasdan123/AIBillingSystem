/**
 * What the demo application's database login may do, table by table, and
 * the proof the application asks for at startup that the migration which
 * set this up has finished.
 *
 * The application login gets exactly what is listed here and nothing else.
 * The migration grants from this list; the application, at startup, reads
 * its own privileges back and stops unless they match it exactly.
 *
 * Kept apart from demoEnvironment.ts, which the pre-migration check is
 * built from on its own.
 */
import { createHash } from 'crypto';
import {
  DEMO_AI_USAGE_TABLE,
  DEMO_MIGRATION_LOCK_HELD_SQL,
  DEMO_MIGRATION_HOLD_TABLE,
  DEMO_MIGRATION_STATE_TABLE,
  DEMO_REQUIRED_REFERENCE_TABLES,
  DEMO_RESET_LEDGER_SCHEMA,
  DEMO_RESET_LEDGER_TABLE,
  demoRequiredDataProblems,
  isDemoMigrationRunId,
} from './demoEnvironment';

/**
 * Every table in the public schema and what the application does to it:
 *   r read   a add rows   w change rows   d remove rows   '' nothing
 *
 * Each entry is what the server code does to that table today, including
 * the rows the nightly reset removes (a test compares this list with the
 * code and with the schema, in both directions). A new table, or a new kind of write to an existing one,
 * needs a line here before the demo migration will finish.
 */
export const DEMO_RUNTIME_TABLE_ACCESS: Readonly<Record<string, string>> = {
  activity_progress_log: 'ard',
  ai_learning_data: 'ard',
  ai_model_insights: 'arwd',
  amendment_requests: 'arwd',
  appeal_outcomes: 'ard',
  appeals: 'arwd',
  appointment_requests: 'arwd',
  appointment_types: 'arwd',
  appointments: 'arwd',
  assessment_schedules: 'arwd',
  audit_log: 'ar',
  authorization_audit_log: 'ard',
  baa_records: 'arwd',
  bank_accounts: 'ard',
  bank_items: 'arwd',
  bank_transactions: 'arwd',
  billing_engine_periods: 'arwd',
  blanche_conversations: 'ard',
  booking_settings: 'arwd',
  breach_incidents: 'arwd',
  claim_corrections: 'ard',
  claim_events: 'ard',
  claim_follow_ups: 'arwd',
  claim_line_items: 'arwd',
  claim_outcomes: 'arwd',
  claim_status_checks: 'ard',
  claims: 'arwd',
  compliance_checks: 'arwd',
  conversations: 'arwd',
  cpt_code_equivalencies: 'ard',
  cpt_code_mappings: 'ar',
  cpt_codes: 'r',
  data_capture_events: 'rd',
  deposit_exceptions: 'arwd',
  deposit_match_members: 'ard',
  deposit_matches: 'ard',
  eligibility_alerts: 'arwd',
  eligibility_checks: 'arwd',
  exercise_bank: 'ard',
  expenses: 'arwd',
  fee_schedules: 'arwd',
  goal_progress_notes: 'ard',
  goal_templates: 'rd',
  google_reviews: 'arwd',
  icd10_codes: 'r',
  initial_evaluations: 'arwd',
  insurance_billing_preferences: '',
  insurance_billing_rules: 'r',
  insurance_data_cache: 'arwd',
  insurance_rates: 'arwd',
  insurances: 'r',
  intake_form_submissions: 'arwd',
  intake_form_templates: 'arwd',
  invites: 'arwd',
  invoices: 'rd',
  maintenance_windows: 'arwd',
  mcp_api_keys: 'arwd',
  mcp_oauth_state: 'ard',
  message_notifications: 'arwd',
  messages: 'arwd',
  metric_snapshots: 'ard',
  notification_preferences: 'arwd',
  notification_templates: 'arwd',
  online_bookings: 'arwd',
  outcome_measure_templates: 'arwd',
  patient_assessments: 'arwd',
  patient_consents: 'arwd',
  patient_documents: 'arwd',
  patient_feedback: 'arwd',
  patient_insurance_authorizations: 'arwd',
  patient_payment_methods: 'arwd',
  patient_payments: 'ard',
  patient_plan_benefits: 'arwd',
  patient_plan_documents: 'arwd',
  patient_portal_access: 'arwd',
  patient_progress_notes: 'arwd',
  patient_statements: 'arwd',
  patients: 'arwd',
  payer_contracts: 'arwd',
  payer_credentials: 'arwd',
  payer_crosswalk: 'r',
  payer_enrollments: 'arwd',
  payer_integrations: 'rw',
  payer_rates: 'arwd',
  payer_search_cache: 'ard',
  payment_plan_installments: 'arwd',
  payment_plans: 'arwd',
  payment_postings: 'arwd',
  payment_transactions: 'arwd',
  payments: 'ard',
  pdms2_assessments: 'arwd',
  practice_cpt_rates: 'arwd',
  practice_locations: 'arwd',
  practice_payer_map: 'arwd',
  practice_payment_settings: 'arwd',
  practices: 'arwd',
  progress_notes: 'arwd',
  provider_credentials: 'arwd',
  recovery_events: 'ard',
  referral_communications: 'ard',
  referral_sources: 'arwd',
  referrals: 'arwd',
  reimbursement_benchmarks: '',
  reimbursement_optimizations: 'arwd',
  remittance_advice: 'arwd',
  remittance_line_items: 'arwd',
  review_requests: 'arwd',
  saved_reports: 'ard',
  sessions: 'arwd',
  soap_intervention_templates: 'arwd',
  soap_note_drafts: 'ard',
  soap_note_goal_progress: 'ard',
  soap_note_templates: 'rd',
  soap_notes: 'arwd',
  soap_save_operations: 'arwd',
  sso_configurations: 'arwd',
  superbills: 'arwd',
  support_ticket_replies: 'arwd',
  support_tickets: 'arwd',
  survey_assignments: 'arwd',
  survey_responses: 'ard',
  survey_templates: 'ard',
  telehealth_sessions: 'arwd',
  telehealth_settings: 'arwd',
  therapist_availability: 'arwd',
  therapist_time_off: 'ard',
  therapy_bank: 'ard',
  time_entries: 'arwd',
  treatment_authorizations: 'arwd',
  treatment_goals: 'arwd',
  treatment_interventions: 'arwd',
  treatment_objectives: 'arwd',
  treatment_plans: 'arwd',
  treatment_sessions: 'ard',
  user_locations: 'arwd',
  users: 'arwd',
  waitlist: 'arwd',
  webhook_endpoints: 'ard',
  webhook_events: 'arwd',
};

/**
 * Reference data: read-only for the application in the demo environment,
 * whatever the code would otherwise do. Loaded by the migration only.
 */
export const DEMO_READ_ONLY_REFERENCE_TABLES: ReadonlyArray<string> = [...DEMO_REQUIRED_REFERENCE_TABLES];

/**
 * Places where the application code writes to a reference table. The
 * database refuses every one of them to the demo application login. Who
 * can reach each, and what they are told (server/services/demoCatalog.ts):
 *
 *   icd10_codes INSERT   POST /api/icd10-codes, any signed-in user. In the
 *                        demo: a plain explanation; no write is attempted.
 *   insurances INSERT/UPDATE   POST /api/insurances, billing or admin. In
 *                        the demo: a payer already listed is returned as it
 *                        is; otherwise a plain explanation, no write.
 *   payer_crosswalk *    /api/admin/payer-crosswalk, administrators only.
 *                        The demo's accounts are not administrators.
 *   cpt_codes UPDATE     storage function with no route calling it.
 *
 * A new entry here is a review question: who can reach it, and what should
 * the demo tell them.
 */
export const DEMO_REFERENCE_WRITES_FOR_REVIEW: Readonly<Record<string, ReadonlyArray<string>>> = {
  cpt_codes: ['UPDATE'], // server/storage/claims.ts
  icd10_codes: ['INSERT'], // server/storage/claims.ts
  insurances: ['INSERT', 'UPDATE'], // server/storage/claims.ts
  payer_crosswalk: ['INSERT', 'UPDATE', 'DELETE'], // server/routes/payer-crosswalk.ts
};

/** The demo-only tables. Rows are added and changed, never removed; the migration record is read only. */
export const DEMO_RUNTIME_OPS_ACCESS: Readonly<Record<string, string>> = {
  [DEMO_RESET_LEDGER_TABLE]: 'arw',
  [DEMO_AI_USAGE_TABLE]: 'arw',
  [DEMO_MIGRATION_STATE_TABLE]: 'r',
  [DEMO_MIGRATION_HOLD_TABLE]: 'r',
};

const PRIVILEGE: Record<string, string> = { r: 'SELECT', a: 'INSERT', w: 'UPDATE', d: 'DELETE' };
const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const TABLE_NAME = /^[a-z_][a-z0-9_]*$/;
const privilegesOf = (letters: string) => letters.split('').map((letter) => PRIVILEGE[letter]);

/** schema-qualified table -> letters, for both schemas. Throws on anything malformed. */
function allAccess(): Array<[string, string]> {
  const entries: Array<[string, string]> = [
    ...Object.entries(DEMO_RUNTIME_TABLE_ACCESS).map(([table, letters]) => [`public.${table}`, letters] as [string, string]),
    ...Object.entries(DEMO_RUNTIME_OPS_ACCESS),
  ];
  for (const [table, letters] of entries) {
    const [schema, name, extra] = table.split('.');
    if (extra !== undefined || !TABLE_NAME.test(schema) || !TABLE_NAME.test(name ?? '') || !/^a?r?w?d?$/.test(letters)) {
      throw new Error(`unusable table access entry: ${table}`);
    }
  }
  return entries;
}

type RowsQuery = (text: string) => Promise<{ rows: Array<Record<string, unknown>> }>;

/**
 * The statements that set the application login's privileges, from nothing
 * each time: everything it holds here is withdrawn, then exactly what the
 * lists above say is granted. Sequences: only those that fill a column of a
 * table the login may add rows to, and only to take the next value. Safe to
 * repeat.
 */
export function demoRuntimeGrantStatements(role: string, database: string): string[] {
  if (!ROLE_NAME.test(role)) throw new Error('unusable runtime role name');
  const db = `"${database.replace(/"/g, '""')}"`;
  const ops = DEMO_RESET_LEDGER_SCHEMA;
  const statements = [
    // Nobody gets CREATE or TEMP in this database by default.
    `REVOKE ALL ON DATABASE ${db} FROM PUBLIC`,
    `REVOKE ALL ON SCHEMA public FROM PUBLIC`,
    `REVOKE ALL ON SCHEMA ${ops} FROM PUBLIC`,
    // The application login, from nothing.
    `REVOKE ALL ON DATABASE ${db} FROM ${role}`,
    `REVOKE ALL ON SCHEMA public, ${ops} FROM ${role}`,
    `REVOKE ALL ON ALL TABLES IN SCHEMA public, ${ops} FROM ${role}`,
    `REVOKE ALL ON ALL SEQUENCES IN SCHEMA public, ${ops} FROM ${role}`,
    `REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public, ${ops} FROM ${role}`,
    `GRANT CONNECT ON DATABASE ${db} TO ${role}`,
    `GRANT USAGE ON SCHEMA public, ${ops} TO ${role}`,
  ];
  const insertable: string[] = [];
  for (const [table, letters] of allAccess()) {
    if (letters === '') continue;
    statements.push(`GRANT ${privilegesOf(letters).join(', ')} ON ${table} TO ${role}`);
    if (letters.includes('a')) insertable.push(table);
  }
  // The sequences behind the columns of tables the login may add rows to.
  statements.push(
    `DO $grant$
     DECLARE seq regclass;
     BEGIN
       FOR seq IN
         SELECT DISTINCT d.objid::regclass
           FROM pg_depend d
           JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
          WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
            AND d.deptype IN ('a', 'i')
            AND d.refobjid = ANY (ARRAY[${insertable.map((table) => `'${table}'`).join(', ')}]::regclass[])
       LOOP
         EXECUTE format('GRANT USAGE ON SEQUENCE %s TO ${role}', seq);
       END LOOP;
     END
     $grant$`,
  );
  return statements;
}

/**
 * What makes a login unfit to run the application: anything that would let
 * it change the schema, and any difference, more or less, between what it
 * holds on each table and the lists above. Reads only. Empty means the
 * login is exactly as intended; a check that cannot be made is a problem.
 */
export async function demoRuntimeLoginProblems(query: RowsQuery, role?: string): Promise<string[]> {
  const problems: string[] = [];
  // Whose privileges are read: this connection's own login (the application
  // at startup), or a named login (the migration, checking what it granted).
  if (role !== undefined && !ROLE_NAME.test(role)) return ['unusable runtime role name'];
  const who = role === undefined ? 'current_user' : `'${role}'::name`;
  const ops = DEMO_RESET_LEDGER_SCHEMA;
  try {
    const { rows } = await query(
      `SELECT r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls,
              has_database_privilege(${who}, current_database(), 'CREATE') AS db_create,
              has_database_privilege(${who}, current_database(), 'TEMP') AS db_temp,
              has_schema_privilege(${who}, 'public', 'CREATE') AS public_create,
              has_schema_privilege(${who}, '${ops}', 'CREATE') AS ops_create,
              (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname IN ('public', '${ops}') AND pg_has_role(${who}, c.relowner, 'USAGE')) AS owned_relations,
              (SELECT count(*)::int FROM pg_namespace n
                WHERE n.nspname IN ('public', '${ops}') AND pg_has_role(${who}, n.nspowner, 'USAGE')) AS owned_schemas,
              (SELECT pg_has_role(${who}, d.datdba, 'USAGE') FROM pg_database d WHERE d.datname = current_database()) AS owns_database,
              (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname IN ('public', '${ops}')
                  AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(${who}, c.oid, 'UPDATE') ELSE false END) AS settable_sequences
         FROM pg_roles r WHERE r.rolname = ${who}`,
    );
    const row = rows?.[0];
    if (!row) return ['the database login could not be read'];
    const yes = (key: string) => row[key] !== false;
    const count = (key: string) => (typeof row[key] === 'number' ? (row[key] as number) : NaN);
    if (yes('rolsuper')) problems.push('the application login is a superuser');
    if (yes('rolcreatedb')) problems.push('the application login can create databases');
    if (yes('rolcreaterole')) problems.push('the application login can create roles');
    if (yes('rolreplication')) problems.push('the application login has the replication attribute');
    if (yes('rolbypassrls')) problems.push('the application login bypasses row security');
    if (yes('owns_database')) problems.push('the application login owns the database');
    if (yes('db_create')) problems.push('the application login can create schemas in the database');
    if (yes('db_temp')) problems.push('the application login can create temporary tables');
    if (yes('public_create')) problems.push('the application login can create objects in the public schema');
    if (yes('ops_create')) problems.push(`the application login can create objects in the ${ops} schema`);
    if (count('owned_schemas') !== 0) problems.push('the application login owns a schema');
    if (count('owned_relations') !== 0) problems.push('the application login owns tables, indexes or sequences');
    if (count('settable_sequences') !== 0) problems.push('the application login can reset a sequence');

    // Table by table: what is held against what is listed.
    const expected = allAccess().map(([table, letters]) => `('${table}', '${letters}')`).join(', ');
    const tables = await query(
      `WITH expected(tbl, letters) AS (VALUES ${expected}),
            actual AS (
              SELECT n.nspname || '.' || c.relname AS tbl,
                     (CASE WHEN has_table_privilege(${who}, c.oid, 'INSERT') THEN 'a' ELSE '' END
                   || CASE WHEN has_table_privilege(${who}, c.oid, 'SELECT') THEN 'r' ELSE '' END
                   || CASE WHEN has_table_privilege(${who}, c.oid, 'UPDATE') THEN 'w' ELSE '' END
                   || CASE WHEN has_table_privilege(${who}, c.oid, 'DELETE') THEN 'd' ELSE '' END) AS letters,
                     has_table_privilege(${who}, c.oid, 'TRUNCATE, REFERENCES, TRIGGER') AS extra
                FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname IN ('public', '${ops}') AND c.relkind IN ('r', 'p', 'v', 'm', 'f'))
       SELECT COALESCE(e.tbl, a.tbl) AS tbl, e.letters AS want, a.letters AS have, a.extra
         FROM expected e FULL JOIN actual a ON a.tbl = e.tbl
        WHERE e.tbl IS NULL OR a.tbl IS NULL OR a.letters <> e.letters OR a.extra
        ORDER BY 1`,
    );
    for (const table of tables.rows ?? []) {
      if (table.have === null) problems.push(`table ${table.tbl} is listed for the application but does not exist`);
      else if (table.want === null) problems.push(`table ${table.tbl} exists but is not in the application's access list`);
      else if (table.extra === true) problems.push(`the application login holds TRUNCATE, REFERENCES or TRIGGER on ${table.tbl}`);
      else problems.push(`the application login's access to ${table.tbl} is not what is listed (run the demo migration)`);
    }
    if (problems.length > 12) {
      const more = problems.length - 12;
      problems.length = 12;
      problems.push(`and ${more} more`);
    }
  } catch {
    problems.push('the database login could not be checked');
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Proof that the expected migration finished
// ---------------------------------------------------------------------------

/**
 * What this build expects the migration to have set up: every table and
 * column of the schema it was built with, the access lists above, and the
 * required reference tables. The migration records this value when it
 * finishes; the application compares it with its own at startup. A build
 * with a different schema or different lists has a different value.
 */
export async function demoExpectedMigrationFingerprint(release: string = process.env.RELEASE_SHA || 'unknown'): Promise<string> {
  const [{ is }, { PgTable, getTableConfig }, schema] = await Promise.all([
    import('drizzle-orm'),
    import('drizzle-orm/pg-core'),
    import('@shared/schema'),
  ]);
  const tables: string[] = [];
  for (const value of Object.values(schema as Record<string, unknown>)) {
    if (!is(value, PgTable)) continue;
    const config = getTableConfig(value);
    const columns = config.columns
      .map((column) => `${column.name}:${column.getSQLType()}:${column.notNull ? 'n' : ''}${column.primary ? 'p' : ''}`)
      .sort();
    tables.push(`${config.schema ?? 'public'}.${config.name}(${columns.join(',')})`);
  }
  const material = JSON.stringify({
    format: 2,
    // The build itself: a success recorded for any other build never matches this one.
    release,
    tables: tables.sort(),
    access: allAccess().sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    reference: [...DEMO_REQUIRED_REFERENCE_TABLES].sort(),
    readOnly: [...DEMO_READ_ONLY_REFERENCE_TABLES].sort(),
  });
  return createHash('sha256').update(material).digest('hex');
}

/**
 * Tables and columns this build's schema defines that the database does not
 * have. Empty means every one of them is there. (Tables the database has
 * and the schema does not are caught by the privilege comparison, which
 * lists every table.)
 */
export async function demoExpectedSchemaProblems(query: RowsQuery): Promise<string[]> {
  const [{ is }, { PgTable, getTableConfig }, schema] = await Promise.all([
    import('drizzle-orm'),
    import('drizzle-orm/pg-core'),
    import('@shared/schema'),
  ]);
  const { rows } = await query(
    `SELECT table_name::text AS table_name, column_name::text AS column_name
       FROM information_schema.columns WHERE table_schema = 'public'`,
  );
  const live = new Set((rows ?? []).map((row) => `${row.table_name}.${row.column_name}`));
  const liveTables = new Set((rows ?? []).map((row) => String(row.table_name)));
  const missing: string[] = [];
  for (const value of Object.values(schema as Record<string, unknown>)) {
    if (!is(value, PgTable)) continue;
    const config = getTableConfig(value);
    if ((config.schema ?? 'public') !== 'public') continue;
    if (!liveTables.has(config.name)) {
      missing.push(`table ${config.name}`);
      continue;
    }
    for (const column of config.columns) {
      if (!live.has(`${config.name}.${column.name}`)) missing.push(`column ${config.name}.${column.name}`);
    }
  }
  if (missing.length === 0) return [];
  const shown = missing.sort().slice(0, 8).join(', ');
  return [`the expected schema is not all there (${missing.length} missing: ${shown}${missing.length > 8 ? ', …' : ''})`];
}

/** A digest of every table and column in the two schemas as they are in the database now. */
export async function demoCatalogDigest(query: RowsQuery): Promise<string> {
  const { rows } = await query(
    `SELECT encode(sha256(convert_to(COALESCE(string_agg(
              n.nspname || '.' || c.relname || '.' || a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text,
              ',' ORDER BY n.nspname, c.relname, a.attname), ''), 'UTF8')), 'hex') AS digest
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public', '${DEMO_RESET_LEDGER_SCHEMA}') AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND a.attnum > 0 AND NOT a.attisdropped`,
  );
  const digest = rows?.[0]?.digest;
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) throw new Error('catalog digest unavailable');
  return digest;
}

/**
 * Why the recorded migration state does not prove that the migration this
 * build expects has finished. Empty means it does: the record says
 * complete, was written for this build's expectations, and the tables and
 * columns are still as they were when it was written.
 */
export async function demoMigrationProofProblems(query: RowsQuery): Promise<string[]> {
  try {
    // An open retry hold means an earlier run may not have stopped, whatever
    // else is recorded: a success written before the hold does not count. A
    // hold table that is missing, or an answer that is not a plain zero,
    // is not "no hold".
    const open = (await query(`SELECT count(*)::int AS open FROM ${DEMO_MIGRATION_HOLD_TABLE} WHERE state <> 'released'`)).rows?.[0]?.open;
    if (open !== 0) return ['a migration run left a retry hold that has not been released'];
    const { rows } = await query(
      `SELECT status, fingerprint, catalog_digest FROM ${DEMO_MIGRATION_STATE_TABLE}`,
    );
    if (!rows || rows.length !== 1) return ['no migration has been recorded'];
    const state = rows[0];
    if (state.status !== 'complete') return ['the last migration did not finish (it is recorded as in progress)'];
    if (state.fingerprint !== (await demoExpectedMigrationFingerprint())) {
      return ['the last finished migration was not the one this build expects'];
    }
    if (state.catalog_digest !== (await demoCatalogDigest(query))) {
      return ['tables or columns have changed since the last finished migration'];
    }
    return [];
  } catch {
    return ['the migration record could not be read'];
  }
}

/**
 * Last step of the migration, and the only place a migration is recorded
 * as complete. The caller has already read back the schema, the reference
 * data and the application login's privileges. The record is written only
 * if the caller's own run is still the one recorded as in progress;
 * returns false, changing nothing, if it is not.
 */
export async function recordDemoMigrationComplete(query: RowsQuery, runId: string): Promise<boolean> {
  if (!isDemoMigrationRunId(runId)) return false;
  const fingerprint = await demoExpectedMigrationFingerprint();
  const digest = await demoCatalogDigest(query);
  const { rows } = await query(
    `UPDATE ${DEMO_MIGRATION_STATE_TABLE}
        SET status = 'complete', fingerprint = '${fingerprint}', catalog_digest = '${digest}', completed_at = now()
      WHERE only_row AND status = 'in_progress' AND run_id = '${runId}'
        AND ${DEMO_MIGRATION_LOCK_HELD_SQL}
      RETURNING 1 AS done`,
  );
  return rows?.length === 1;
}

/**
 * Startup check for the application in the demo environment. Throws, with
 * every problem named, unless: the migration this build expects is recorded
 * as finished, the required schema and reference data are present, and the
 * login can do exactly what is listed and nothing to the schema. Creates
 * and changes nothing.
 */
export async function assertDemoRuntimeDatabase(query: RowsQuery): Promise<void> {
  const problems = await demoRequiredDataProblems(query);
  if (problems.length === 0) problems.push(...(await demoMigrationProofProblems(query)));
  problems.push(...(await demoRuntimeLoginProblems(query)));
  if (problems.length > 0) {
    throw new Error(
      `Demo environment: the database is not ready for the application (${problems.join('; ')}). ` +
        'The application does not create schema or reference data; run the demo migration task.',
    );
  }
}
