/**
 * Demo follow-on: authorization audit rows and failure logs carry no visitor
 * details. Mock-only: no database, no live logs.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const h = vi.hoisted(() => ({ inserted: [] as any[], practiceRows: [{ isDemo: true }] as any[], lookups: 0, lookupFails: false, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

vi.mock('../db', () => {
  const db: any = {
    select: () => ({ from: () => ({ where: () => ({ limit: () => { h.lookups++; return h.lookupFails ? Promise.reject(new Error('db down')) : Promise.resolve(h.practiceRows); } }) }) }),
    insert: () => ({ values: (row: any) => ({ returning: () => { h.inserted.push(row); return Promise.resolve([{ id: 99, ...row }]); } }) }),
  };
  return { db, getDb: () => db };
});
vi.mock('../storage/patients', () => ({ getPatient: vi.fn(), getPatientStatements: vi.fn() }));
vi.mock('../services/logger', () => ({ default: h.logger }));

import { createAuditLogEntry } from '../storage/audit';
import { DemoAuditPracticeError, DEMO_AUDIT_UNLABELED } from '../services/demoAuditAllowlist';
import { consoleErrorSafe, errorLogData } from '../services/demoSafeLogging';

const visitorEntry = () => ({
  practiceId: 7, patientId: 55, authorizationId: 66, actorType: 'user', actorId: 'demo-visitor-3',
  actorEmail: 'visitor@example.test', actorIpAddress: '203.0.113.9', actorUserAgent: 'synthetic/1.0',
  eventType: 'authorization_revoked', eventDetails: { reason: 'synthetic visitor text' },
  dataType: 'eligibility', dataScope: { requestedTypes: ['x'] }, success: false, errorMessage: 'synthetic raw error',
});

describe('authorization audit rows in the demo environment', () => {
  beforeEach(() => { h.inserted.length = 0; h.lookups = 0; h.lookupFails = false; h.practiceRows = [{ isDemo: true }]; vi.stubEnv('DEMO_ENVIRONMENT', 'true'); });
  afterEach(() => vi.unstubAllEnvs());

  it('keeps only the verified practice, fixed labels and the outcome; the row ID comes back', async () => {
    const created = await createAuditLogEntry(visitorEntry());
    expect(h.inserted).toEqual([{ practiceId: 7, actorType: 'user', eventType: 'authorization_revoked', success: false }]);
    expect(created.id).toBe(99);
    const text = JSON.stringify(h.inserted);
    for (const gone of ['55', '66', 'demo-visitor', 'visitor@', '203.0', 'synthetic', 'eligibility']) expect(text).not.toContain(gone);
  });

  it('a label outside the known sets is stored as the fixed fallback', async () => {
    await createAuditLogEntry({ ...visitorEntry(), actorType: 'jane_doe', eventType: 'visitor_typed_this' });
    expect(h.inserted[0]).toMatchObject({ actorType: DEMO_AUDIT_UNLABELED, eventType: DEMO_AUDIT_UNLABELED });
  });

  it('a practice that is not a proven demo practice is refused: nothing is written, nothing is faked', async () => {
    for (const rows of [[{ isDemo: false }], [], [{ isDemo: null }]]) {
      h.practiceRows = rows;
      await expect(createAuditLogEntry(visitorEntry())).rejects.toBeInstanceOf(DemoAuditPracticeError);
    }
    h.lookupFails = true;
    await expect(createAuditLogEntry(visitorEntry())).rejects.toBeInstanceOf(DemoAuditPracticeError);
    for (const practiceId of [undefined, null, '7', 0, -1, 1.5]) {
      await expect(createAuditLogEntry({ ...visitorEntry(), practiceId })).rejects.toBeInstanceOf(DemoAuditPracticeError);
    }
    expect(h.inserted).toEqual([]);
  });

  it('the refusal message names no practice, patient or visitor value', async () => {
    h.practiceRows = [{ isDemo: false }];
    await expect(createAuditLogEntry(visitorEntry())).rejects.toThrow(/^Demo audit write refused: the practice is not a verified demo practice$/);
  });
});

describe('authorization audit rows outside the demo environment', () => {
  beforeEach(() => { h.inserted.length = 0; h.lookups = 0; });
  afterEach(() => vi.unstubAllEnvs());
  it('are inserted exactly as given, with no practice lookup', async () => {
    const entry = visitorEntry();
    await createAuditLogEntry(entry);
    expect(h.inserted[0]).toBe(entry);
    expect(h.lookups).toBe(0);
  });
});

describe('failure logs at the demo-reachable call sites', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.unstubAllEnvs());
  const secret = new Error('visitor@example.test typed this at /api/patients/55');

  it('demo: error class only; elsewhere: the original data, unchanged', () => {
    const raw = { error: secret.message };
    expect(errorLogData(secret, raw, { DEMO_ENVIRONMENT: 'true' })).toEqual({ errorClass: 'Error' });
    expect(errorLogData(Object.assign(new Error('x'), { name: 'visitor@example.test' }), raw, { DEMO_ENVIRONMENT: 'true' })).toEqual({ errorClass: 'Error' });
    expect(errorLogData(secret, raw, {})).toBe(raw);
  });

  it('direct console calls: fixed message and class in the demo, original arguments elsewhere', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    consoleErrorSafe('Error fetching insurance data:', secret, { DEMO_ENVIRONMENT: 'true' });
    expect(spy).toHaveBeenLastCalledWith('Error fetching insurance data:', { errorClass: 'Error' });
    consoleErrorSafe('Error fetching insurance data:', secret, {});
    expect(spy).toHaveBeenLastCalledWith('Error fetching insurance data:', secret);
    spy.mockRestore();
  });

  it('the call sites use the helpers: no raw error reaches a log call in the traced files', () => {
    const read = (f: string) => readFileSync(path.resolve(__dirname, '..', f), 'utf8');
    const auth = read('routes/insuranceAuthorizationRoutes.ts');
    expect(auth).not.toMatch(/logger\.error\([^,]+,\s*\{\s*error:/);
    expect((auth.match(/errorLogData\(/g) ?? []).length).toBe(6);
    const data = read('routes/insuranceDataRoutes.ts');
    expect(data).not.toMatch(/console\.error/);
    expect((data.match(/consoleErrorSafe\(/g) ?? []).length).toBe(5);
    const login = read('routes/localAuth.ts');
    expect(login).toContain("errorLogData(error, { error })");
    expect(login).toContain("errorLogData(err, { error: err })");
  });

  it('audit middleware, demo: write failure and PHI access lines carry labels and class only', async () => {
    vi.stubEnv('DEMO_ENVIRONMENT', 'true');
    vi.resetModules();
    vi.doMock('../storage/audit', () => ({ createAuditLog: vi.fn(async () => { throw Object.assign(new Error('visitor@example.test value'), { stack: 'at /api/patients/55' }); }) }));
    const { auditMiddleware } = await import('../middleware/auditMiddleware');
    const app = express();
    app.use('/api', (req: any, _res, next) => { req.user = { claims: { sub: 'demo-visitor-3' } }; req.authorizedPracticeId = 7; next(); }, auditMiddleware);
    app.get('/api/patients/55', (_req, res) => res.json({ ok: true }));
    await request(app).get('/api/patients/55').set('User-Agent', 'synthetic/1.0').expect(200);
    await new Promise((r) => setTimeout(r, 20));
    const logged = JSON.stringify([...h.logger.info.mock.calls, ...h.logger.error.mock.calls]);
    expect(h.logger.error).toHaveBeenCalledWith('CRITICAL: PHI audit log write failed', { errorClass: 'Error', eventCategory: 'phi_access', eventType: 'view', resourceType: 'patient' });
    expect(h.logger.info).toHaveBeenCalledWith('PHI Access', { action: 'view', resource: 'patient' });
    for (const gone of ['demo-visitor', 'visitor@', '55', '/api/', 'stack', '127.0.0.1', '::1']) expect(logged).not.toContain(gone);
    vi.doUnmock('../storage/audit');
  });
});
