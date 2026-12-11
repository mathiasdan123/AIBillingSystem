/**
 * Practice ownership on co-signing a SOAP note:
 *
 *   POST /api/soap-notes/:id/cosign   (routes/soap-notes.ts)
 *
 * The route checked that the caller is the supervisor of the note's
 * therapist, but never whose note it was. It loaded any note by id, and its
 * answers (404 / "not pending" / "not authorized") told a caller from another
 * practice whether a note exists and whether it awaits co-signature; where a
 * supervisor link crossed practices it also let the co-sign through. These
 * tests expect a note of another practice to be refused exactly as a
 * nonexistent one is, before the note is loaded and with nothing written,
 * while the existing supervisor / status / action rules keep answering as
 * they did inside the caller's own practice.
 *
 * routes/soap-notes.ts is registered twice (at /api/soap-notes and at /api),
 * so the same handler also answers POST /api/:id/cosign; both are exercised.
 *
 * MOCKED here so this runs under plain `npm test`: storage, the database, the
 * logger, the billing accuracy review module (imported by the router, never
 * called by this route) and isAuthenticated -- the stand-in sets the same
 * request shape the real one leaves behind (req.user.claims.sub plus
 * userPracticeId / userRole / isPlatformAdmin). The global /api middleware
 * (audit, MFA, rate limiting) is not mounted. The same behaviour against
 * real PostgreSQL, a real password login and the real isAuthenticated is in
 * soapNoteCosignOwnership.integration.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import * as fs from 'fs';
import * as path from 'path';

const { mockStorage } = vi.hoisted(() => {
  const names = ['getSoapNoteOwnership', 'getSoapNote', 'getUser', 'updateSoapNoteCosignStatus', 'getPendingCosignNotes'];
  const mockStorage: Record<string, any> = {};
  for (const n of names) mockStorage[n] = vi.fn();
  return { mockStorage };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: {}, getDb: () => ({}) }));
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../services/aiBillingAccuracyReview', () => ({
  getInsuranceBillingRules: vi.fn(),
  reviewBillingCodeAccuracy: vi.fn(),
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

const SERVER_DIR = path.resolve(__dirname, '..');
const MINE = 1;
const THEIRS = 2;
const ME = 'supervisor-1'; // the signed-in supervisor
const MISSING = 999;

// Who supervises whom. `mine-*` therapists work in my practice.
const users: Record<string, any> = {
  [ME]: { id: ME, firstName: 'Syn', lastName: 'Supervisor' },
  'mine-supervised-by-me': { id: 'mine-supervised-by-me', supervisorId: ME },
  'mine-supervised-by-other': { id: 'mine-supervised-by-other', supervisorId: 'supervisor-2' },
  // A therapist whose notes sit in ANOTHER practice but who lists me as supervisor.
  'theirs-supervised-by-me': { id: 'theirs-supervised-by-me', supervisorId: ME },
  'theirs-supervised-by-other': { id: 'theirs-supervised-by-other', supervisorId: 'supervisor-2' },
};

// note id -> the practice its session is filed under / its patient belongs to,
// its co-sign state and its therapist
const notes: Record<number, { session: number; patient: number; cosignStatus: string; therapistId: string | null }> = {
  // another practice's notes
  60: { session: THEIRS, patient: THEIRS, cosignStatus: 'pending', therapistId: 'theirs-supervised-by-me' },
  67: { session: THEIRS, patient: THEIRS, cosignStatus: 'not_required', therapistId: 'theirs-supervised-by-other' },
  68: { session: THEIRS, patient: THEIRS, cosignStatus: 'pending', therapistId: 'theirs-supervised-by-other' },
  // my practice's notes
  61: { session: MINE, patient: MINE, cosignStatus: 'pending', therapistId: 'mine-supervised-by-me' },
  62: { session: MINE, patient: MINE, cosignStatus: 'pending', therapistId: 'mine-supervised-by-other' },
  64: { session: MINE, patient: MINE, cosignStatus: 'approved', therapistId: 'mine-supervised-by-me' },
  65: { session: MINE, patient: MINE, cosignStatus: 'pending', therapistId: null },
  66: { session: MINE, patient: MINE, cosignStatus: 'pending', therapistId: 'no-such-user' },
  // session filed under my practice, but its patient is another practice's
  63: { session: MINE, patient: THEIRS, cosignStatus: 'pending', therapistId: 'mine-supervised-by-me' },
};

const NOT_FOUND = { message: 'SOAP note not found' };
const APPROVE = { action: 'approve' };

/** Nothing was written and the note itself was never loaded. */
const expectUntouched = () => {
  expect(mockStorage.updateSoapNoteCosignStatus).not.toHaveBeenCalled();
  expect(mockStorage.getSoapNote).not.toHaveBeenCalled();
};

/** The mounts of this router, in the order server/routes.ts lists them. */
function registrationOrder(): string[] {
  const routesTs = fs.readFileSync(path.join(SERVER_DIR, 'routes.ts'), 'utf8');
  return [...routesTs.matchAll(/app\.use\('([^']+)',\s*soapNotesRouter\)/g)].map((m) => m[1]);
}

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  for (const prefix of registrationOrder()) app.use(prefix, soapNotesRouter);
  return app;
}

let app: Express;

beforeEach(() => {
  vi.clearAllMocks();
  caller = { sub: ME, practiceId: MINE, role: 'therapist', isPlatformAdmin: false };
  mockStorage.getSoapNoteOwnership.mockImplementation(async (id: number) =>
    notes[id] ? { sessionPracticeId: notes[id].session, patientPracticeId: notes[id].patient } : undefined,
  );
  mockStorage.getSoapNote.mockImplementation(async (id: number) =>
    notes[id] ? { id, cosignStatus: notes[id].cosignStatus, therapistId: notes[id].therapistId, subjective: 'synthetic' } : undefined,
  );
  mockStorage.getUser.mockImplementation(async (id: string) => users[id]);
  mockStorage.updateSoapNoteCosignStatus.mockImplementation(async (id: number, data: any) => ({
    id, cosignStatus: data.cosignStatus, cosignedAt: data.cosignedAt, cosignRejectionReason: data.cosignRejectionReason ?? null,
  }));
  app = buildApp();
});

// ==================== which handler answers ====================

describe('registration: this path is answered by the handler under test', () => {
  it('mounts the router at both prefixes server/routes.ts registers it under', () => {
    expect(registrationOrder()).toEqual(['/api/soap-notes', '/api']);
  });

  /**
   * Source scan of every router server/routes.ts mounts by prefix: list every
   * registered POST / all / use route whose full path could match the
   * request. Only the handler under test may, so no router registered earlier
   * answers instead and no router-wide gate sits in front. Regex-based: it
   * sees routes declared with a literal path string, which is how every route
   * file here declares them.
   */
  it('no other registered route can answer a co-sign request', () => {
    const index = fs.readFileSync(path.join(SERVER_DIR, 'routes', 'index.ts'), 'utf8');
    const fileOf: Record<string, string> = {};
    for (const m of index.matchAll(/export \{([^}]+)\} from '\.\/([^']+)'/g)) {
      for (const part of m[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop();
        if (name) fileOf[name] = `${m[2]}.ts`;
      }
    }
    const routesTs = fs.readFileSync(path.join(SERVER_DIR, 'routes.ts'), 'utf8');
    const used = [...routesTs.matchAll(/app\.use\(\s*'([^']+)'\s*,\s*(\w+)\s*\)/g)].map((m) => ({ prefix: m[1], name: m[2] }));
    const mounts = used.filter((u) => fileOf[u.name]);
    expect(mounts.length).toBeGreaterThan(80);
    // Mounted by prefix but not a router file: the global /api middleware
    // (not exercised in this file) and the financial-role gate.
    expect([...new Set(used.filter((u) => !fileOf[u.name]).map((u) => u.name))].sort()).toEqual(
      ['auditMiddleware', 'conditionalMfaRequired', 'conditionalRequireMfaSetup', 'demoKeptAccountBoundary', 'mfaSetupRequired', 'requireFinancialRole'],
    );
    const financialPrefixes = used.filter((u) => u.name === 'requireFinancialRole').map((u) => u.prefix);
    for (const prefix of financialPrefixes) expect('/api/soap-notes/61/cosign'.startsWith(prefix), `${prefix} gates co-sign`).toBe(false);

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

    // Self-check that the scan sees a route another file serves under /api.
    expect(answers('/api/soap-notes/7/goal-progress')).toEqual(['treatment-plans.ts post /soap-notes/:id/goal-progress @ /api']);

    expect(answers('/api/soap-notes/61/cosign')).toEqual(['soap-notes.ts post /:id/cosign @ /api/soap-notes']);
    // The second mount of the same router: the same handler, nothing else.
    expect(answers('/api/61/cosign')).toEqual(['soap-notes.ts post /:id/cosign @ /api']);
  });
});

// ==================== another practice's note ====================

describe("POST /api/soap-notes/:id/cosign: a note outside the caller's practice", () => {
  for (const base of ['/api/soap-notes', '/api']) {
    it(`${base}/:id/cosign: being the therapist's supervisor is not enough -- another practice's pending note is refused as a nonexistent one is`, async () => {
      // Note 60 is pending and its therapist names the caller as supervisor.
      for (const body of [APPROVE, { action: 'reject', rejectionReason: 'synthetic' }]) {
        const foreign = await request(app).post(`${base}/60/cosign`).send(body);
        const missing = await request(app).post(`${base}/${MISSING}/cosign`).send(body);
        expect(foreign.status).toBe(404);
        expect(missing.status).toBe(404);
        expect(foreign.body).toEqual(missing.body);
        expect(foreign.body).toEqual(NOT_FOUND);
      }
      expectUntouched();
      // Refused before the therapist / supervisor accounts are looked up.
      expect(mockStorage.getUser).not.toHaveBeenCalled();
    });
  }

  it("the answer does not show whether another practice's note exists, is pending, or is the caller's to co-sign", async () => {
    // 67: exists, not pending. 68: pending, supervised by someone else. Unpatched: 400 and 403.
    for (const id of [67, 68, MISSING]) {
      const res = await request(app).post(`/api/soap-notes/${id}/cosign`).send(APPROVE);
      expect(res.status, `note ${id}`).toBe(404);
      expect(res.body).toEqual(NOT_FOUND);
    }
    expectUntouched();
    expect(mockStorage.getUser).not.toHaveBeenCalled();
  });

  it('a malformed id gets the same answer, without any lookup', async () => {
    for (const id of ['abc', '0', '-1', '1.5', '61abc']) {
      const res = await request(app).post(`/api/soap-notes/${id}/cosign`).send(APPROVE);
      expect(res.status, `id ${id}`).toBe(404);
      expect(res.body).toEqual(NOT_FOUND);
    }
    expect(mockStorage.getSoapNoteOwnership).not.toHaveBeenCalled();
    expectUntouched();
  });

  it("a note whose session is filed under the caller's practice but whose patient is another practice's is refused the same way", async () => {
    // Note 63 is pending and its therapist is supervised by the caller.
    const res = await request(app).post('/api/soap-notes/63/cosign').send(APPROVE);
    expect(res.status).toBe(404);
    expect(res.body).toEqual(NOT_FOUND);
    expectUntouched();
  });

  it('a caller with no practice is refused, even for a note of their own supervisee', async () => {
    caller = { sub: ME, practiceId: undefined, role: 'therapist', isPlatformAdmin: false };
    const res = await request(app).post('/api/soap-notes/61/cosign').send(APPROVE);
    expect(res.status).toBe(404);
    expect(res.body).toEqual(NOT_FOUND);
    expectUntouched();
  });

  it('no platform-admin exemption on this route: a platform admin cannot co-sign a note of another practice', async () => {
    caller = { sub: ME, practiceId: MINE, role: 'admin', isPlatformAdmin: true };
    const res = await request(app).post(`/api/soap-notes/60/cosign?practiceId=${THEIRS}`).send(APPROVE);
    expect(res.status).toBe(404);
    expect(res.body).toEqual(NOT_FOUND);
    expectUntouched();
  });

  it("the foreign-note answer comes before the action is validated: an invalid action tells nothing either", async () => {
    const foreign = await request(app).post('/api/soap-notes/60/cosign').send({ action: 'nonsense' });
    const missing = await request(app).post(`/api/soap-notes/${MISSING}/cosign`).send({ action: 'nonsense' });
    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual(missing.body);
    expectUntouched();
  });
});

// ==================== the caller's own practice ====================

describe("POST /api/soap-notes/:id/cosign: within the caller's practice (unchanged rules)", () => {
  it('the supervisor approves a pending note of their supervisee', async () => {
    const res = await request(app)
      .post('/api/soap-notes/61/cosign')
      // Nothing about the co-signer is taken from the body.
      .send({ action: 'approve', cosignedBy: 'someone-else', supervisorId: 'someone-else' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ message: 'SOAP note approved', cosignStatus: 'approved', cosignedBy: 'Syn Supervisor' });

    expect(mockStorage.updateSoapNoteCosignStatus).toHaveBeenCalledTimes(1);
    const [id, data] = mockStorage.updateSoapNoteCosignStatus.mock.calls[0];
    expect(id).toBe(61);
    expect(data).toMatchObject({ cosignedBy: ME, cosignStatus: 'approved', cosignRejectionReason: undefined });
    expect(data.cosignedAt).toBeInstanceOf(Date);
  });

  it('the supervisor rejects a pending note with a reason, at the second registered path too', async () => {
    const res = await request(app).post('/api/61/cosign').send({ action: 'reject', rejectionReason: 'synthetic reason' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ message: 'SOAP note rejected', cosignStatus: 'rejected', rejectionReason: 'synthetic reason' });
    const [id, data] = mockStorage.updateSoapNoteCosignStatus.mock.calls[0];
    expect(id).toBe(61);
    expect(data).toMatchObject({ cosignedBy: ME, cosignStatus: 'rejected', cosignRejectionReason: 'synthetic reason' });
  });

  it('a missing or invalid action still answers 400 and writes nothing', async () => {
    for (const body of [{}, { action: 'nonsense' }, { action: '' }]) {
      const res = await request(app).post('/api/soap-notes/61/cosign').send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.message).toMatch(/Invalid action/);
    }
    expect(mockStorage.updateSoapNoteCosignStatus).not.toHaveBeenCalled();
  });

  it('a note that is not pending still answers 400', async () => {
    const res = await request(app).post('/api/soap-notes/64/cosign').send(APPROVE);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'SOAP note is not pending co-signature' });
    expect(mockStorage.updateSoapNoteCosignStatus).not.toHaveBeenCalled();
  });

  it('a note with no therapist still answers 400', async () => {
    const res = await request(app).post('/api/soap-notes/65/cosign').send(APPROVE);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'SOAP note has no associated therapist' });
    expect(mockStorage.updateSoapNoteCosignStatus).not.toHaveBeenCalled();
  });

  it("someone who is not the therapist's supervisor still answers 403, as does a therapist account that cannot be found", async () => {
    for (const id of [62, 66]) {
      const res = await request(app).post(`/api/soap-notes/${id}/cosign`).send(APPROVE);
      expect(res.status, `note ${id}`).toBe(403);
      expect(res.body).toEqual({ message: 'You are not authorized to co-sign this note' });
    }
    expect(mockStorage.updateSoapNoteCosignStatus).not.toHaveBeenCalled();
  });

  it('a request with no authenticated user id still answers 401 and looks nothing up', async () => {
    caller = { sub: undefined, practiceId: MINE, role: 'therapist', isPlatformAdmin: false };
    const res = await request(app).post('/api/soap-notes/61/cosign').send(APPROVE);
    expect(res.status).toBe(401);
    expect(mockStorage.getSoapNoteOwnership).not.toHaveBeenCalled();
    expectUntouched();
  });
});
