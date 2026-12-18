/**
 * Demo audit rows never hold what a visitor supplied.
 *
 * Mock-only: the database is replaced by a recorder, so these checks cover
 * the write path (what is hashed and what is inserted) and nothing else.
 */
import { createHash } from 'crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { inserted } = vi.hoisted(() => ({ inserted: [] as any[] }));

vi.mock('../db', () => {
  const db: any = {
    select: () => ({ from: () => ({ orderBy: () => ({ limit: () => Promise.resolve([{ integrityHash: 'previous-hash' }]) }) }) }),
    insert: () => ({
      values: (row: any) => ({ returning: () => { inserted.push(row); return Promise.resolve([{ id: 1, ...row }]); } }),
    }),
  };
  return { db, getDb: () => db };
});
vi.mock('../storage/patients', () => ({ getPatient: vi.fn(), getPatientStatements: vi.fn() }));

import { canonicalAuditPayload, createAuditLog } from '../storage/audit';
import { DEMO_AUDIT_UNLABELED, auditEntryForEnvironment } from '../services/demoAuditAllowlist';

const hashOf = (previous: string, row: Record<string, unknown>) =>
  createHash('sha256').update(previous + canonicalAuditPayload(row as any)).digest('hex');

const VISITOR_FIELDS = ['resourceId', 'userId', 'practiceId', 'ipAddress', 'userAgent', 'details'] as const;

const normalEvent = () => ({
  eventCategory: 'phi_access', eventType: 'read', resourceType: 'patient', resourceId: '123',
  userId: 'demo-sign-in-0', practiceId: 7, ipAddress: '203.0.113.9', userAgent: 'synthetic-agent/1.0',
  details: { path: '/api/patients/123', note: 'synthetic visitor text' }, success: true,
});
const failedSignIn = () => ({
  eventCategory: 'auth', eventType: 'login_failed', resourceType: null, resourceId: null,
  userId: null, practiceId: null, ipAddress: '203.0.113.10', userAgent: 'synthetic-agent/2.0',
  details: { email: 'visitor@example.test', reason: 'bad password' }, success: false,
});

describe('audit rows in the demo environment', () => {
  beforeEach(() => { inserted.length = 0; });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('a normal demo event keeps fixed labels and the outcome and nothing a visitor supplied', async () => {
    vi.stubEnv('DEMO_ENVIRONMENT', 'true');
    await createAuditLog(normalEvent() as any);
    expect(inserted).toHaveLength(1);
    const row = inserted[0];
    expect(row).toMatchObject({ eventCategory: 'phi_access', eventType: 'read', resourceType: 'patient', success: true });
    for (const field of VISITOR_FIELDS) expect(row[field]).toBeNull();
    expect(typeof row.integrityHash).toBe('string');
    expect(JSON.stringify(row)).not.toMatch(/203\.0\.113|synthetic|demo-sign-in|\/api\/patients/);
  });

  it('a failed sign-in with no practice is covered by the environment boundary, not a practice check', async () => {
    vi.stubEnv('DEMO_ENVIRONMENT', 'true');
    await createAuditLog(failedSignIn() as any);
    const row = inserted[0];
    expect(row).toMatchObject({ eventCategory: 'auth', eventType: 'login_failed', success: false });
    for (const field of VISITOR_FIELDS) expect(row[field]).toBeNull();
    expect(JSON.stringify(row)).not.toMatch(/visitor@|example\.test|203\.0\.113|bad password/);
  });

  it('the hash covers exactly the sanitized payload that is stored, chained on the previous row', async () => {
    vi.stubEnv('DEMO_ENVIRONMENT', 'true');
    for (const entry of [normalEvent(), failedSignIn()]) {
      inserted.length = 0;
      await createAuditLog(entry as any);
      const { integrityHash, ...stored } = inserted[0];
      expect(integrityHash).toBe(hashOf('previous-hash', stored));
      // Not the hash of what the visitor sent.
      expect(integrityHash).not.toBe(hashOf('previous-hash', entry));
    }
  });

  it('a malformed label is replaced, never stored', () => {
    vi.stubEnv('DEMO_ENVIRONMENT', 'true');
    const out = auditEntryForEnvironment({ ...normalEvent(), eventCategory: 'visitor typed this', eventType: 'a@b.test', resourceType: '/api/x?id=1' } as any);
    expect(out).toMatchObject({ eventCategory: DEMO_AUDIT_UNLABELED, eventType: DEMO_AUDIT_UNLABELED, resourceType: null });
  });

  it('a well-formed label that is not a known one is replaced too', () => {
    vi.stubEnv('DEMO_ENVIRONMENT', 'true');
    const out = auditEntryForEnvironment({
      ...normalEvent(), eventCategory: 'jane_doe_notes', eventType: 'visitor_typed_this', resourceType: 'my_secret_thing',
    } as any);
    expect(out).toMatchObject({ eventCategory: DEMO_AUDIT_UNLABELED, eventType: DEMO_AUDIT_UNLABELED, resourceType: null });
    // Known labels pass through unchanged.
    expect(auditEntryForEnvironment(normalEvent() as any)).toMatchObject({
      eventCategory: 'phi_access', eventType: 'read', resourceType: 'patient',
    });
  });

  it('only the demo switch counts: other values leave the entry alone', () => {
    for (const value of ['false', '', 'TRUE ', undefined]) {
      const env = value === undefined ? {} : { DEMO_ENVIRONMENT: value };
      const entry = normalEvent() as any;
      const out = auditEntryForEnvironment(entry, env as any);
      // 'TRUE ' is the demo switch (trimmed, case-insensitive), as everywhere else.
      if (value === 'TRUE ') expect(out.details).toBeNull();
      else expect(out).toBe(entry);
    }
  });
});

describe('audit rows outside the demo environment', () => {
  beforeEach(() => { inserted.length = 0; });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('are stored and hashed exactly as before, visitor-style fields included', async () => {
    vi.stubEnv('DEMO_ENVIRONMENT', '');
    const entry = normalEvent();
    await createAuditLog(entry as any);
    const { integrityHash, ...stored } = inserted[0];
    expect(stored).toEqual({ ...entry, success: true });
    expect(integrityHash).toBe(hashOf('previous-hash', entry));
  });
});
