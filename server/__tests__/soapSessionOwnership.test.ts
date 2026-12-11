/**
 * Practice ownership on the three routes behind "save a SOAP note":
 *
 *   POST /api/sessions                      (routes/sessions.ts)
 *   POST /api/soap-notes                    (routes/soap-notes.ts)
 *   POST /api/sessions/:id/generate-claim   (routes/sessions.ts)
 *
 * Each one took a record id from the request and acted on it without asking
 * whose it was. These tests expect a foreign or inconsistent reference to be
 * refused exactly as a nonexistent id is, with nothing written and nothing
 * about the record returned, while the same-practice request keeps working.
 *
 * MOCKED here so this runs under plain `npm test`: storage, the database,
 * the logger, the billing accuracy review (no AI client is ever built) and
 * isAuthenticated -- the stand-in sets the same request shape the real one
 * leaves behind (req.user.claims.sub plus userPracticeId / userRole /
 * isPlatformAdmin). The global /api middleware (audit, MFA, rate limiting,
 * demo gate) is not mounted. The same behaviour against real PostgreSQL,
 * a real password login and the real isAuthenticated is in
 * soapSessionOwnership.integration.test.ts.
 *
 * Routers are mounted in the order server/routes.ts registers them, and a
 * source scan checks that no other registered route can answer these paths.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import * as fs from 'fs';
import * as path from 'path';

const { mockStorage, mockReview } = vi.hoisted(() => {
  const names = [
    'getTreatmentSession', 'getPatient', 'hasRequiredTreatmentConsents', 'createSoapNote',
    'getUser', 'upsertUser', 'createSession', 'getAllSessions', 'getTreatmentSessions', 'getClaims', 'getCptCodes',
    'getIcd10Codes', 'getPatients', 'createClaim', 'createClaimLineItem', 'createClaimWithLineItems',
    'resolvePracticeCptRate', 'recalculateClaimTotal', 'getSoapNoteBySession',
  ];
  const mockStorage: Record<string, any> = {};
  for (const n of names) mockStorage[n] = vi.fn();
  return { mockStorage, mockReview: vi.fn() };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: {}, getDb: () => ({}) }));
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../services/aiBillingAccuracyReview', () => ({
  getInsuranceBillingRules: vi.fn(async () => ({ rules: [], preferences: null })),
  reviewBillingCodeAccuracy: mockReview,
}));

let caller: { sub?: string; practiceId?: number; role: string; isPlatformAdmin: boolean };
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: caller.sub } };
    req.userPracticeId = caller.practiceId;
    req.userRole = caller.role;
    req.isPlatformAdmin = caller.isPlatformAdmin;
    next();
  },
}));

import soapNotesRouter from '../routes/soap-notes';
import sessionsRouter from '../routes/sessions';

const SERVER_DIR = path.resolve(__dirname, '..');
const MINE = 1;
const THEIRS = 2;
const ME = 'user-1';
const MISSING = 999;

const patients: Record<number, any> = {
  20: { id: 20, practiceId: THEIRS },
  21: { id: 21, practiceId: MINE, insuranceProvider: 'Synthetic Payer' },
  22: { id: 22, practiceId: MINE },
};
const sessions: Record<number, any> = {
  50: { id: 50, practiceId: THEIRS, patientId: 20, cptCodeId: 1, units: 1, sessionDate: '2026-01-05' },
  51: { id: 51, practiceId: MINE, patientId: 21, cptCodeId: 1, units: 1, sessionDate: '2026-01-05' },
  // Filed under my practice but pointing at another practice's patient.
  53: { id: 53, practiceId: MINE, patientId: 20, cptCodeId: 1, units: 1, sessionDate: '2026-01-05' },
  // Filed under my practice but its patient no longer exists.
  54: { id: 54, practiceId: MINE, patientId: MISSING, cptCodeId: 1, units: 1, sessionDate: '2026-01-05' },
};

const NOTE = { subjective: 'syn S', objective: 'syn O', assessment: 'syn A', plan: 'syn P' };
const WRITES = ['createSoapNote', 'createSession', 'upsertUser', 'createClaim', 'createClaimLineItem', 'createClaimWithLineItems'];
// Reads that only happen once a request has been let through.
const LATER_READS = ['hasRequiredTreatmentConsents', 'getClaims', 'getPatients', 'getSoapNoteBySession', 'getAllSessions'];
const expectNothingTouched = () => {
  for (const fn of [...WRITES, ...LATER_READS]) expect(mockStorage[fn], fn).not.toHaveBeenCalled();
};

/** The mounts of these two routers, in the order server/routes.ts lists them. */
function registrationOrder(): Array<{ prefix: string; name: string }> {
  const routesTs = fs.readFileSync(path.join(SERVER_DIR, 'routes.ts'), 'utf8');
  const re = /app\.use\('([^']+)',\s*(soapNotesRouter|sessionsRouter)\)/g;
  const found: Array<{ prefix: string; name: string }> = [];
  for (let m = re.exec(routesTs); m; m = re.exec(routesTs)) found.push({ prefix: m[1], name: m[2] });
  return found;
}

function buildApp(): Express {
  const routers: Record<string, any> = { soapNotesRouter, sessionsRouter };
  const app = express();
  app.use(express.json());
  for (const mount of registrationOrder()) app.use(mount.prefix, routers[mount.name]);
  return app;
}

let app: Express;

beforeEach(() => {
  vi.clearAllMocks();
  caller = { sub: ME, practiceId: MINE, role: 'therapist', isPlatformAdmin: false };
  mockStorage.getTreatmentSession.mockImplementation(async (id: number) => sessions[id]);
  // Only the unpatched handlers scan every session; kept answerable so a run
  // against them fails on the missing ownership check, not on the mock.
  mockStorage.getAllSessions.mockImplementation(async () => Object.values(sessions));
  mockStorage.getTreatmentSessions.mockImplementation(async (practiceId: number) => Object.values(sessions).filter((x: any) => x.practiceId === practiceId));
  mockStorage.getPatient.mockImplementation(async (id: number) => patients[id]);
  mockStorage.hasRequiredTreatmentConsents.mockResolvedValue({ hasConsent: true, missingConsents: [] });
  mockStorage.createSoapNote.mockImplementation(async (n: any) => ({ id: 700, ...n }));
  mockStorage.createSession.mockImplementation(async (s: any) => ({ id: 800, ...s }));
  mockStorage.getClaims.mockResolvedValue([]);
  mockStorage.getPatients.mockImplementation(async (pid: number) => Object.values(patients).filter((p) => p.practiceId === pid));
  mockStorage.getCptCodes.mockResolvedValue([{ id: 1, code: '97530-SYN', description: 'Synthetic CPT' }]);
  mockStorage.getIcd10Codes.mockResolvedValue([]);
  mockStorage.getSoapNoteBySession.mockResolvedValue(undefined);
  mockStorage.resolvePracticeCptRate.mockResolvedValue('100.00');
  mockStorage.createClaim.mockImplementation(async (c: any) => ({ id: 900, ...c }));
  mockStorage.createClaimLineItem.mockImplementation(async (l: any) => ({ id: 901, ...l }));
  mockStorage.recalculateClaimTotal.mockResolvedValue('100.00');
  mockReview.mockResolvedValue({
    lineItems: [{ cptCodeId: 1, cptCode: '97530-SYN', description: 'Synthetic CPT', units: 1, modifier: null, reasoning: 'synthetic' }],
    totalUnits: 1, estimatedAmount: 100, complianceScore: 100, accuracyNotes: 'synthetic', suppressedCodes: [],
  });
  app = buildApp();
});

// ==================== which handler answers ====================

describe('registration: these paths are answered by the handlers under test', () => {
  it('mounts the routers in the order server/routes.ts registers them', () => {
    expect(registrationOrder()).toEqual([
      { prefix: '/api/soap-notes', name: 'soapNotesRouter' },
      { prefix: '/api', name: 'soapNotesRouter' },
      { prefix: '/api', name: 'sessionsRouter' },
    ]);
  });

  /**
   * Source scan of every router server/routes.ts mounts by prefix (only two
   * of them are mounted in this file): for each request below, list every registered
   * POST / all / use route whose full path could match it. Exactly one may --
   * the handler under test -- so no router registered earlier shadows it and
   * no router-wide gate sits in front of it. Regex-based: it sees routes
   * declared with a literal path string, which is how every route file here
   * declares them.
   */
  it('no other registered route can answer these three requests', () => {
    // router name -> file, from the re-exports in routes/index.ts
    const index = fs.readFileSync(path.join(SERVER_DIR, 'routes', 'index.ts'), 'utf8');
    const fileOf: Record<string, string> = {};
    for (const m of index.matchAll(/export \{([^}]+)\} from '\.\/([^']+)'/g)) {
      for (const part of m[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop();
        if (name) fileOf[name] = `${m[2]}.ts`;
      }
    }
    expect(Object.keys(fileOf).length).toBeGreaterThan(80);

    // every app.use('<prefix>', <name>) in registration order
    const routesTs = fs.readFileSync(path.join(SERVER_DIR, 'routes.ts'), 'utf8');
    const used = [...routesTs.matchAll(/app\.use\(\s*'([^']+)'\s*,\s*(\w+)\s*\)/g)].map((m) => ({ prefix: m[1], name: m[2] }));
    const mounts = used.filter((u) => fileOf[u.name]);
    expect(mounts.length).toBeGreaterThan(80);
    // What is mounted by prefix but is not a router file: the global /api
    // middleware (not exercised in this file) and the financial-role gate,
    // which is not placed on any prefix these three requests fall under.
    expect([...new Set(used.filter((u) => !fileOf[u.name]).map((u) => u.name))].sort()).toEqual(
      ['auditMiddleware', 'conditionalMfaRequired', 'conditionalRequireMfaSetup', 'demoKeptAccountBoundary', 'mfaSetupRequired', 'requireFinancialRole'],
    );
    const financialPrefixes = used.filter((u) => u.name === 'requireFinancialRole').map((u) => u.prefix);
    for (const target of ['/api/soap-notes', '/api/sessions', '/api/sessions/51/generate-claim']) {
      for (const prefix of financialPrefixes) expect(target.startsWith(prefix), `${prefix} gates ${target}`).toBe(false);
    }

    const toRegex = (pattern: string, prefixOnly: boolean) => {
      const body = pattern
        .replace(/\/+$/, '')
        .split('/')
        .map((seg) => (seg.startsWith(':') ? '[^/]+' : seg === '*' ? '.*' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        .join('/');
      return new RegExp(`^${body}${prefixOnly ? '(/.*)?' : '/?'}$`);
    };

    const answers = (target: string) => {
      const hits: string[] = [];
      for (const mount of mounts) {
        const src = fs.readFileSync(path.join(SERVER_DIR, 'routes', fileOf[mount.name]), 'utf8');
        for (const m of src.matchAll(/router\.(post|all|use)\(\s*(['"`])([^'"`]*)\2/g)) {
          const full = `${mount.prefix}${m[3] === '/' ? '' : m[3]}`;
          if (toRegex(full, m[1] === 'use').test(target)) hits.push(`${fileOf[mount.name]} ${m[1]} ${m[3]} @ ${mount.prefix}`);
        }
        // router.use(handler) with no path gates everything under the mount.
        if (/router\.use\(\s*[A-Za-z_(]/.test(src) && toRegex(mount.prefix, true).test(target)) {
          hits.push(`${fileOf[mount.name]} use (router-wide) @ ${mount.prefix}`);
        }
      }
      return hits;
    };

    // Self-check that the scan does see a route another file serves under a
    // shared prefix (the goal-link route lives in treatment-plans.ts at /api).
    expect(answers('/api/soap-notes/7/goal-progress')).toEqual(['treatment-plans.ts post /soap-notes/:id/goal-progress @ /api']);

    expect(answers('/api/soap-notes')).toEqual(['soap-notes.ts post / @ /api/soap-notes']);
    expect(answers('/api/sessions')).toEqual(['sessions.ts post /sessions @ /api']);
    expect(answers('/api/sessions/51/generate-claim')).toEqual(['sessions.ts post /sessions/:id/generate-claim @ /api']);

    // Nothing registers these paths directly on the app either.
    const direct: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__' && entry.name !== 'node_modules') walk(full);
        } else if (entry.name.endsWith('.ts')) {
          for (const m of fs.readFileSync(full, 'utf8').matchAll(/app\.(post|all)\(\s*(['"`])([^'"`]*)\2/g)) {
            if (/\/api\/(sessions|soap-notes)(\/|$)/.test(m[3])) direct.push(`${path.relative(SERVER_DIR, full)} ${m[1]} ${m[3]}`);
          }
        }
      }
    };
    walk(SERVER_DIR);
    expect(direct).toEqual([]);
  });
});

// ==================== POST /api/soap-notes ====================

describe('POST /api/soap-notes', () => {
  it("another practice's session is refused exactly as a nonexistent one, before consent is read or anything is written", async () => {
    const foreign = await request(app).post('/api/soap-notes').send({ ...NOTE, sessionId: 50 });
    const missing = await request(app).post('/api/soap-notes').send({ ...NOTE, sessionId: MISSING });
    expect(foreign.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(foreign.body).toEqual(missing.body);
    expect(foreign.body).toEqual({ message: 'Session not found' });
    expectNothingTouched();
  });

  it("a patientId of the caller's own practice does not get a note onto another practice's session", async () => {
    const res = await request(app).post('/api/soap-notes').send({ ...NOTE, sessionId: 50, patientId: 21 });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Session not found' });
    expectNothingTouched();
  });

  it('a session whose own patient is in another practice, or is gone, is refused the same way', async () => {
    for (const sessionId of [53, 54]) {
      const res = await request(app).post('/api/soap-notes').send({ ...NOTE, sessionId });
      expect(res.status, `session ${sessionId}`).toBe(404);
      expect(res.body).toEqual({ message: 'Session not found' });
    }
    expectNothingTouched();
  });

  it('a patientId that is not the session patient is rejected with one answer, whoever that id belongs to', async () => {
    const bodies = [];
    for (const patientId of [22 /* mine, another patient */, 20 /* another practice */, MISSING, 'abc']) {
      const res = await request(app).post('/api/soap-notes').send({ ...NOTE, sessionId: 51, patientId });
      expect(res.status, `patientId ${patientId}`).toBe(400);
      bodies.push(res.body);
    }
    for (const body of bodies) expect(body).toEqual({ message: 'patientId does not match the session' });
    expectNothingTouched();
  });

  it('a missing or malformed sessionId is rejected without any lookup', async () => {
    for (const sessionId of [undefined, null, 'abc', -1, 0, 1.5]) {
      const res = await request(app).post('/api/soap-notes').send({ ...NOTE, sessionId });
      expect(res.status, `sessionId ${String(sessionId)}`).toBe(400);
    }
    expect(mockStorage.getTreatmentSession).not.toHaveBeenCalled();
    expectNothingTouched();
  });

  it('a caller with no practice is refused', async () => {
    caller = { sub: ME, practiceId: undefined, role: 'therapist', isPlatformAdmin: false };
    const res = await request(app).post('/api/soap-notes').send({ ...NOTE, sessionId: 51 });
    expect(res.status).toBe(404);
    expectNothingTouched();
  });

  it('same practice: the note is saved, consent is checked for the session patient, and the draft claim is filed for that session', async () => {
    const res = await request(app).post('/api/soap-notes').send({ ...NOTE, sessionId: 51, patientId: 21 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 700, sessionId: 51, subjective: 'syn S' });
    expect(res.body.generatedClaim).toMatchObject({ id: 900 });

    expect(mockStorage.hasRequiredTreatmentConsents.mock.calls).toEqual([[21]]);
    expect(mockStorage.createSoapNote).toHaveBeenCalledTimes(1);
    expect(mockStorage.createClaim).toHaveBeenCalledTimes(1);
    expect(mockStorage.createClaim.mock.calls[0][0]).toMatchObject({ practiceId: MINE, patientId: 21, sessionId: 51, status: 'draft' });
    // The billing review reads payer rates for the session's practice.
    expect(mockReview.mock.calls[0][6]).toBe(MINE);
    // The claim step uses the authorized session, not a scan of every practice's sessions.
    expect(mockStorage.getAllSessions).not.toHaveBeenCalled();
  });

  it('consent is checked for the session patient even when the body names no patient (the session-recorder shape)', async () => {
    const res = await request(app).post('/api/soap-notes').send({ ...NOTE, sessionId: 51, dataSource: 'voice' });
    expect(res.status).toBe(200);
    expect(mockStorage.hasRequiredTreatmentConsents.mock.calls).toEqual([[21]]);
  });

  it('a consent check that cannot be completed stops the save', async () => {
    mockStorage.hasRequiredTreatmentConsents.mockRejectedValue(new Error('synthetic lookup failure'));
    const res = await request(app).post('/api/soap-notes').send({ ...NOTE, sessionId: 51 });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('CONSENT_VERIFICATION_FAILED');
    for (const fn of WRITES) expect(mockStorage[fn], fn).not.toHaveBeenCalled();
  });

  it('builds the note from the clinical fields only: ownership, author, signature and co-sign fields in the body are dropped', async () => {
    const clinical = {
      ...NOTE,
      location: 'Sensory gym', sessionType: 'individual', interventions: ['Synthetic activity'],
      progressNotes: 'syn progress', homeProgram: 'syn home program',
      aiSuggestedCptCodes: [{ code: '97530-SYN', units: 1 }], originalCptCode: 1, optimizedCptCode: 1,
      cptOptimizationReason: 'syn reason', dataSource: 'ai_generated',
    };
    const spoofed = {
      id: 424242, practiceId: THEIRS, userId: 'someone-else', therapistId: 'someone-else',
      therapistSignature: 'data:forged', therapistSignedAt: '2020-01-01T00:00:00Z', therapistSignedName: 'Forged Name',
      therapistCredentials: 'FORGED', signatureIpAddress: '203.0.113.9',
      cosignedBy: 'someone-else', cosignedAt: '2020-01-01T00:00:00Z', cosignStatus: 'approved', cosignRejectionReason: 'none',
      createdAt: '2001-01-01T00:00:00Z', updatedAt: '2001-01-01T00:00:00Z',
    };
    const res = await request(app).post('/api/soap-notes').send({ ...clinical, ...spoofed, sessionId: 51, patientId: 21 });
    expect(res.status).toBe(200);

    expect(mockStorage.createSoapNote).toHaveBeenCalledTimes(1);
    // Exactly the clinical fields plus the authorized session -- nothing else.
    expect(mockStorage.createSoapNote.mock.calls[0][0]).toEqual({ ...clinical, sessionId: 51 });
    expect(mockStorage.upsertUser).not.toHaveBeenCalled();
  });

  it('a platform admin is refused a session of another practice, like any other caller, and nothing is written', async () => {
    caller = { sub: 'platform-admin', practiceId: MINE, role: 'admin', isPlatformAdmin: true };
    const res = await request(app).post('/api/soap-notes').send({ ...NOTE, sessionId: 50 });
    expect(res.status).toBe(404);
    expect(mockStorage.createClaim).not.toHaveBeenCalled();
  });
});

// ==================== POST /api/sessions/:id/generate-claim ====================

describe('POST /api/sessions/:id/generate-claim', () => {
  it("another practice's session is refused exactly as a nonexistent or malformed id, with nothing read, written or returned", async () => {
    const foreign = await request(app).post('/api/sessions/50/generate-claim').send({});
    const missing = await request(app).post(`/api/sessions/${MISSING}/generate-claim`).send({});
    const malformed = await request(app).post('/api/sessions/abc/generate-claim').send({});
    for (const res of [foreign, missing, malformed]) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'Session not found' });
    }
    expectNothingTouched();
    expect(mockStorage.getCptCodes).not.toHaveBeenCalled();
  });

  it('a practiceId in the query string does not widen an ordinary caller', async () => {
    const res = await request(app).post(`/api/sessions/50/generate-claim?practiceId=${THEIRS}`).send({});
    expect(res.status).toBe(404);
    expectNothingTouched();
  });

  it('a session whose own patient is in another practice, or is gone, is refused the same way', async () => {
    for (const sessionId of [53, 54]) {
      const res = await request(app).post(`/api/sessions/${sessionId}/generate-claim`).send({});
      expect(res.status, `session ${sessionId}`).toBe(404);
      expect(res.body).toEqual({ message: 'Session not found' });
    }
    expectNothingTouched();
  });

  it('same practice: the claim is generated for the session, its patient and its practice', async () => {
    const res = await request(app).post('/api/sessions/51/generate-claim').send({});
    expect(res.status).toBe(200);
    expect(mockStorage.createClaim).toHaveBeenCalledTimes(1);
    expect(mockStorage.createClaim.mock.calls[0][0]).toMatchObject({ practiceId: MINE, patientId: 21, sessionId: 51, status: 'draft' });
    expect(mockStorage.getAllSessions).not.toHaveBeenCalled();
  });

  it('same practice: a session that already has a claim still answers 400, unchanged', async () => {
    mockStorage.getClaims.mockResolvedValue([{ id: 5, sessionId: 51, practiceId: MINE }]);
    const res = await request(app).post('/api/sessions/51/generate-claim').send({});
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Session already has a claim');
    expect(mockStorage.createClaim).not.toHaveBeenCalled();
  });

  it("a platform admin acts in their own practice: another practice's session is not found, with or without ?practiceId=", async () => {
    caller = { sub: 'platform-admin', practiceId: MINE, role: 'admin', isPlatformAdmin: true };
    const withoutParam = await request(app).post('/api/sessions/50/generate-claim').send({});
    const withParam = await request(app).post(`/api/sessions/50/generate-claim?practiceId=${THEIRS}`).send({});
    const missing = await request(app).post(`/api/sessions/${MISSING}/generate-claim?practiceId=${THEIRS}`).send({});
    for (const res of [withoutParam, withParam]) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual(missing.body);
    }
    expect(mockStorage.createClaim).not.toHaveBeenCalled();
    expect(mockStorage.getClaims).not.toHaveBeenCalled();

    // Their own practice's session is billed in their own practice, whatever practice the request names.
    const own = await request(app).post(`/api/sessions/51/generate-claim?practiceId=${THEIRS}`).send({});
    expect(own.status).toBe(200);
    expect(mockStorage.getClaims.mock.calls).toEqual([[MINE]]);
    expect(mockStorage.createClaim.mock.calls[0][0]).toMatchObject({ practiceId: MINE, patientId: 21, sessionId: 51 });
  });
});

// ==================== POST /api/sessions ====================

describe('POST /api/sessions', () => {
  const SESSION = { sessionDate: '2026-01-05', duration: 45, cptCodeId: 1, units: 1, status: 'completed' };

  it("another practice's patient is refused exactly as a nonexistent one, and nothing is written", async () => {
    const foreign = await request(app).post('/api/sessions').send({ ...SESSION, patientId: 20 });
    const missing = await request(app).post('/api/sessions').send({ ...SESSION, patientId: MISSING });
    expect(foreign.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(foreign.body).toEqual(missing.body);
    expect(foreign.body).toEqual({ message: 'Patient not found' });
    expectNothingTouched();
  });

  it('a missing or malformed patientId is rejected', async () => {
    for (const patientId of [undefined, null, 'abc', 0]) {
      const res = await request(app).post('/api/sessions').send({ ...SESSION, patientId });
      expect(res.status, `patientId ${String(patientId)}`).toBe(400);
    }
    expectNothingTouched();
  });

  it("same practice: the session is filed under the caller's practice, for that patient, with the caller as therapist", async () => {
    const res = await request(app).post('/api/sessions').send({ ...SESSION, patientId: 21, therapistId: ME, notes: 'syn notes' });
    expect(res.status).toBe(200);
    expect(mockStorage.createSession).toHaveBeenCalledTimes(1);
    expect(mockStorage.createSession.mock.calls[0][0]).toMatchObject({
      ...SESSION, notes: 'syn notes', practiceId: MINE, patientId: 21, therapistId: ME,
    });
  });

  it('a therapistId in the body is not trusted, and no user row is created for one that matches nobody', async () => {
    for (const therapistId of ['another-real-user', 'ghost-therapist', 'session-recorder', '']) {
      mockStorage.createSession.mockClear();
      const res = await request(app).post('/api/sessions').send({ ...SESSION, patientId: 21, therapistId, practiceId: THEIRS });
      expect(res.status, `therapistId "${therapistId}"`).toBe(200);
      const written = mockStorage.createSession.mock.calls[0][0];
      expect(written.therapistId).toBe(ME);
      expect(written.practiceId).toBe(MINE);
    }
    expect(mockStorage.upsertUser).not.toHaveBeenCalled();
    expect(mockStorage.getUser).not.toHaveBeenCalled();
  });

  it('a request with no authenticated user id writes nothing', async () => {
    caller = { sub: undefined, practiceId: MINE, role: 'therapist', isPlatformAdmin: false };
    const res = await request(app).post('/api/sessions').send({ ...SESSION, patientId: 21, therapistId: 'ghost-therapist' });
    expect(res.status).toBe(401);
    expectNothingTouched();
  });

  it("a platform admin acts in their own practice: another practice's patient is not found, with or without ?practiceId=", async () => {
    caller = { sub: 'platform-admin', practiceId: MINE, role: 'admin', isPlatformAdmin: true };
    const withoutParam = await request(app).post('/api/sessions').send({ ...SESSION, patientId: 20 });
    const withParam = await request(app).post(`/api/sessions?practiceId=${THEIRS}`).send({ ...SESSION, patientId: 20, practiceId: THEIRS });
    const missing = await request(app).post(`/api/sessions?practiceId=${THEIRS}`).send({ ...SESSION, patientId: MISSING });
    for (const res of [withoutParam, withParam]) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual(missing.body);
    }
    expect(mockStorage.createSession).not.toHaveBeenCalled();

    // Their own practice's patient gets a session in their own practice, whatever practice the request names.
    const own = await request(app).post(`/api/sessions?practiceId=${THEIRS}`).send({ ...SESSION, patientId: 21, practiceId: THEIRS });
    expect(own.status).toBe(200);
    expect(mockStorage.createSession.mock.calls[0][0]).toMatchObject({ practiceId: MINE, patientId: 21, therapistId: 'platform-admin' });
  });
});
