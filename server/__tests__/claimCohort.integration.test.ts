/**
 * The claim population behind the paid rate and denial rate, against a REAL
 * PostgreSQL.
 *
 * The dashboard stats, the Claims page summary and the Daily Insights 7-day
 * rate each run their own query. They must count the same claims, so this seeds
 * one set of rows and runs all three. The rows include the cases a mocked
 * database cannot judge: rejected claims, reopened claims (back in draft with
 * their original send timestamps), claims that never left draft, demo-tagged
 * rows, and another practice's rows.
 *
 * Self-skips unless CLAIM_COHORT_DATABASE_URL is set (CI provides a postgres
 * service container; locally: a scratch Postgres). The test works in its own
 * schema with a claims table holding the columns these queries read, and drops
 * the schema afterwards.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';

const DB_URL = process.env.CLAIM_COHORT_DATABASE_URL ?? '';
const SCHEMA = `claim_cohort_test_${process.pid}`;

vi.mock('../db', async () => {
  const url = process.env.CLAIM_COHORT_DATABASE_URL ?? '';
  if (!url) return { db: {}, getDb: async () => ({}) };
  const { Pool: P } = await import('pg');
  const { drizzle: d } = await import('drizzle-orm/node-postgres');
  const pool = new P({ connectionString: url, options: `-c search_path=claim_cohort_test_${process.pid}` });
  const db = d(pool);
  return { db, getDb: async () => db };
});

const run = DB_URL ? describe : describe.skip;

run('claim rate cohort against real Postgres', () => {
  let admin: Pool;
  let testDb: ReturnType<typeof drizzle>;
  let getDashboardStats: (practiceId: number) => Promise<any>;
  let getClaimsStatusSummary: (practiceId: number) => Promise<any>;
  let getCollectionRate: (practiceId: number) => Promise<any>;
  let getClaimCountsByDateRange: (db: any, practiceId: number, start: Date, end: Date) => Promise<any>;
  let practiceAnalytics: typeof import('../services/practiceAnalyticsService');

  const PRACTICE = 1;
  const OTHER_PRACTICE = 2;
  const SENT = new Date();

  // [status, submittedAt, clearinghouseSubmittedAt, isDemo, practice]
  type Row = [string, Date | null, Date | null, boolean, number];
  const rows: Record<string, Row> = {
    // ---- in the cohort -------------------------------------------------
    paid1: ['paid', SENT, SENT, false, PRACTICE],
    paid2: ['paid', SENT, null, false, PRACTICE],
    denied: ['denied', SENT, SENT, false, PRACTICE],
    pending: ['submitted', SENT, SENT, false, PRACTICE],
    inAppeal: ['appeal', SENT, SENT, false, PRACTICE],
    // Rejected by the clearinghouse/payer front end: transmitted, so in the base.
    rejected: ['rejected', null, null, false, PRACTICE],
    // A denied or rejected claim that was REOPENED: back to draft for correction,
    // but it still has the timestamps from when it was first sent.
    reopenedFromDenial: ['draft', SENT, SENT, false, PRACTICE],
    reopenedClearinghouseOnly: ['draft', null, SENT, false, PRACTICE],
    // Marked submitted by status alone (no timestamps recorded).
    submittedStatusOnly: ['submitted', null, null, false, PRACTICE],
    // ---- not in the cohort ---------------------------------------------
    plainDraft: ['draft', null, null, false, PRACTICE],
    held: ['held', null, null, false, PRACTICE],
    // Sent, then closed on purpose with a reason (for example a duplicate sent
    // in error). The send timestamps are still there; the status takes it out.
    voidedAfterSend: ['voided', SENT, SENT, false, PRACTICE],
    voidedNoTimestamps: ['voided', null, null, false, PRACTICE],
    // ---- excluded rows ---------------------------------------------------
    demoPaid: ['paid', SENT, SENT, true, PRACTICE],
    demoDenied: ['denied', SENT, SENT, true, PRACTICE],
    demoSubmitted: ['submitted', SENT, SENT, true, PRACTICE],
    otherPracticePaid: ['paid', SENT, SENT, false, OTHER_PRACTICE],
    otherPracticeDenied: ['denied', SENT, SENT, false, OTHER_PRACTICE],
  };

  // Cohort for PRACTICE, by hand from the table above:
  //   paid1, paid2, denied, pending, inAppeal, rejected, reopenedFromDenial,
  //   reopenedClearinghouseOnly, submittedStatusOnly  = 9 claims
  // of which 2 are paid and 1 is denied.
  const EXPECTED = { transmitted: 9, transmittedPaid: 2, transmittedDenied: 1 };

  beforeAll(async () => {
    admin = new Pool({ connectionString: DB_URL });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    // Only the columns the three queries read.
    await admin.query(`
      CREATE TABLE ${SCHEMA}.claims (
        id serial PRIMARY KEY,
        practice_id integer NOT NULL,
        is_demo boolean NOT NULL DEFAULT false,
        status varchar DEFAULT 'draft',
        total_amount numeric(10,2) NOT NULL DEFAULT 100,
        paid_amount numeric(10,2),
        submitted_at timestamp,
        paid_at timestamp,
        clearinghouse_submitted_at timestamp,
        denial_prediction jsonb,
        insurance_id integer,
        session_id integer,
        denial_reason text,
        created_at timestamp DEFAULT now()
      )`);
    // The practice analytics page reads claims through these: payer, service
    // line and treating provider. Only the columns its queries read.
    await admin.query(`CREATE TABLE ${SCHEMA}.cpt_codes (id serial PRIMARY KEY, code varchar, description varchar)`);
    await admin.query(`CREATE TABLE ${SCHEMA}.claim_line_items (id serial PRIMARY KEY, claim_id integer, cpt_code_id integer, amount numeric(10,2))`);
    await admin.query(`CREATE TABLE ${SCHEMA}.treatment_sessions (id serial PRIMARY KEY, therapist_id varchar)`);
    await admin.query(`CREATE TABLE ${SCHEMA}.users (id varchar PRIMARY KEY, first_name varchar, last_name varchar, practice_id integer, role varchar)`);
    await admin.query(`CREATE TABLE ${SCHEMA}.appointments (id serial PRIMARY KEY, therapist_id varchar, practice_id integer, start_time timestamp)`);
    // The collection rate groups by payer name.
    await admin.query(`CREATE TABLE ${SCHEMA}.insurances (id serial PRIMARY KEY, name varchar)`);
    for (const [status, submittedAt, chAt, isDemo, practice] of Object.values(rows)) {
      await admin.query(
        `INSERT INTO ${SCHEMA}.claims (practice_id, is_demo, status, submitted_at, clearinghouse_submitted_at, paid_amount, paid_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [practice, isDemo, status, submittedAt, chAt, status === 'paid' ? 100 : null, status === 'paid' ? SENT : null],
      );
    }
    // One payer, one service code and one provider, shared by every claim, with
    // a single 100.00 line each. The earlier queries do not read these columns.
    await admin.query(`INSERT INTO ${SCHEMA}.insurances (id, name) VALUES (1, 'Synthetic Payer')`);
    await admin.query(`INSERT INTO ${SCHEMA}.cpt_codes (id, code, description) VALUES (1, '97530', 'Therapeutic activities')`);
    await admin.query(`INSERT INTO ${SCHEMA}.users (id, first_name, last_name, practice_id, role) VALUES ('prov-1', 'Rowan', 'Example', ${PRACTICE}, 'therapist')`);
    await admin.query(`INSERT INTO ${SCHEMA}.treatment_sessions (id, therapist_id) VALUES (1, 'prov-1')`);
    await admin.query(`UPDATE ${SCHEMA}.claims SET insurance_id = 1, session_id = 1`);
    await admin.query(`INSERT INTO ${SCHEMA}.claim_line_items (claim_id, cpt_code_id, amount) SELECT id, 1, 100 FROM ${SCHEMA}.claims`);
    testDb = drizzle(new Pool({ connectionString: DB_URL, options: `-c search_path=${SCHEMA}` }));
    ({ getDashboardStats, getCollectionRate } = await import('../storage/analytics'));
    ({ getClaimsStatusSummary } = await import('../storage/claims'));
    ({ getClaimCountsByDateRange } = await import('../services/insightsReportService'));
    practiceAnalytics = await import('../services/practiceAnalyticsService');
  }, 60_000);

  afterAll(async () => {
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await admin.end();
    }
  });

  it('dashboard: counts the cohort, including rejected and reopened claims, and no demo or other-practice rows', async () => {
    const stats = await getDashboardStats(PRACTICE);
    expect(stats.transmittedClaims).toBe(EXPECTED.transmitted);
    expect(stats.successRate).toBeCloseTo((EXPECTED.transmittedPaid / EXPECTED.transmitted) * 100, 6);
    expect(stats.denialRate).toBeCloseTo((EXPECTED.transmittedDenied / EXPECTED.transmitted) * 100, 6);
  });

  it('dashboard: average days to payment is unavailable, not a placeholder number', async () => {
    const stats = await getDashboardStats(PRACTICE);
    expect(stats.avgDaysToPayment).toBeNull();
  });

  it('claims page summary: same cohort and the same demo exclusion as the dashboard', async () => {
    const summary = await getClaimsStatusSummary(PRACTICE);
    expect(summary.transmitted).toBe(EXPECTED.transmitted);
    expect(summary.transmittedPaid).toBe(EXPECTED.transmittedPaid);
    expect(summary.transmittedDenied).toBe(EXPECTED.transmittedDenied);
  });

  it('daily insights: same cohort and demo exclusion for the claims in the window', async () => {
    const start = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const end = new Date(Date.now() + 60 * 60 * 1000);
    const counts = await getClaimCountsByDateRange(testDb, PRACTICE, start, end);
    expect(counts.transmitted).toBe(EXPECTED.transmitted);
    expect(counts.transmittedDenied).toBe(EXPECTED.transmittedDenied);
  });

  it('daily insights: its totals also leave demo-tagged and other-practice rows out', async () => {
    const start = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const end = new Date(Date.now() + 60 * 60 * 1000);
    const counts = await getClaimCountsByDateRange(testDb, PRACTICE, start, end);
    // 13 non-demo claims for the practice (9 in the cohort + plain draft + held
    // + 2 voided). This is a count of rows, not of the cohort.
    expect(counts.total).toBe(13);
  });

  it('a claim reopened for correction stays in the base but is not counted as denied', async () => {
    const stats = await getDashboardStats(PRACTICE);
    // 1 denied of 9, not 1 of 7: the two reopened claims did not drop out of the base.
    expect(stats.denialRate).toBeCloseTo((1 / 9) * 100, 6);
    expect(stats.denialRate).not.toBeCloseTo((1 / 7) * 100, 2);
  });

  it('a voided claim is outside every rate and billed total, and is counted on its own', async () => {
    const stats = await getDashboardStats(PRACTICE);
    expect(stats.transmittedClaims).toBe(EXPECTED.transmitted);

    const summary = await getClaimsStatusSummary(PRACTICE);
    expect(summary.voided).toBe(2);
    expect(summary.transmitted).toBe(EXPECTED.transmitted);
    // 14 rows for the practice are not voided (11 + 3 demo-tagged), 100.00 each.
    expect(summary.totalAmount).toBe(1400);

    const start = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const end = new Date(Date.now() + 60 * 60 * 1000);
    const counts = await getClaimCountsByDateRange(testDb, PRACTICE, start, end);
    expect(counts.transmitted).toBe(EXPECTED.transmitted);

    // Billed: the 11 non-demo, non-voided rows. Collected: the 2 paid rows.
    const rate = await getCollectionRate(PRACTICE);
    expect(rate.totalBilled).toBe(1100);
    expect(rate.totalCollected).toBe(200);
  });

  it('practice analytics: a voided claim is outside the billed totals, the claim counts and the rates', async () => {
    const start = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const end = new Date(Date.now() + 60 * 60 * 1000);
    // This page counts every row of the practice in the window (it does not
    // apply the cohort or the demo tag): 16 rows, 2 of them voided, 100.00
    // each, so 14 claims and 1,400.00 billed. 3 rows are paid, 2 are denied.
    const NOT_VOIDED = 14;

    const revenue = await practiceAnalytics.getRevenueBreakdown(PRACTICE, start, end);
    expect(revenue.byPayer).toEqual([expect.objectContaining({ payerName: 'Synthetic Payer', totalBilled: 1400, totalPaid: 300, claimCount: NOT_VOIDED })]);
    expect(revenue.byCpt).toEqual([expect.objectContaining({ cptCode: '97530', totalBilled: 1400, totalPaid: 300, claimCount: NOT_VOIDED })]);
    expect(revenue.byProvider).toEqual([expect.objectContaining({ providerId: 'prov-1', totalBilled: 1400, totalPaid: 300, claimCount: NOT_VOIDED })]);

    const [payer] = await practiceAnalytics.getPayerPerformance(PRACTICE, start, end);
    expect(payer.totalClaims).toBe(NOT_VOIDED);
    expect(payer.denialRate).toBeCloseTo((2 / NOT_VOIDED) * 100, 1);

    const [provider] = await practiceAnalytics.getProviderProductivity(PRACTICE, start, end);
    expect(provider.claimsSubmitted).toBe(NOT_VOIDED);
    expect(provider.avgClaimValue).toBe(100);

    const trends = await practiceAnalytics.getTrendData(PRACTICE, 1);
    expect(trends.reduce((sum: number, month: any) => sum + month.claimVolume, 0)).toBe(NOT_VOIDED);

    // Already excluded before this change; pinned here with the rest.
    const metrics = await practiceAnalytics.getClaimMetrics(PRACTICE, start, end);
    expect(metrics.totalSubmitted).toBe(11);
    expect(metrics.totalDenied).toBe(2);
  });

  it('a rejected claim lowers the paid rate but is not counted as a denial', async () => {
    const stats = await getDashboardStats(PRACTICE);
    expect(stats.successRate).toBeCloseTo((2 / 9) * 100, 6);
    expect(stats.denialRate).toBeCloseTo((1 / 9) * 100, 6);
  });
});
