/**
 * Practice ownership on listing and signing SOAP notes:
 *
 *   GET  /api/soap-notes            (routes/soap-notes.ts)
 *   POST /api/soap-notes/:id/sign   (routes/soap-notes.ts)
 *
 * The list returned every practice's notes, and signing took a note id and
 * signed it without asking whose note it was. These tests expect the list to
 * be read for the caller's practice only, and a note of another practice to
 * be refused for signing exactly as a nonexistent one is, with nothing
 * changed, while same-practice listing and signing keep working.
 *
 * routes/soap-notes.ts is registered twice (at /api/soap-notes and at /api),
 * so the same two handlers also answer GET /api and POST /api/:id/sign; both
 * spellings are exercised.
 *
 * MOCKED here so this runs under plain `npm test`: storage, the database, the
 * logger, the billing accuracy review module (imported by the router, never
 * called by these routes) and isAuthenticated -- the stand-in sets the same
 * request shape the real one leaves behind (req.user.claims.sub plus
 * userPracticeId / userRole / isPlatformAdmin). The global /api middleware
 * (audit, MFA, rate limiting) is not mounted. The same behaviour against
 * real PostgreSQL, a real password login and the real isAuthenticated is in
 * soapNoteListSignOwnership.integration.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import * as fs from 'fs';
import * as path from 'path';

const { mockStorage } = vi.hoisted(() => {
  const names = [
    'getSoapNotesForPractice', 'countSoapNotesForPractice', 'getSoapNoteOwnership', 'getSoapNoteSigningState',
    'getAllSoapNotes', 'countAllSoapNotes', 'getSoapNote', 'getUser', 'signSoapNote',
  ];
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
const ME = 'user-1';
const MISSING = 999;

// id -> where the note's session is filed and where that session's patient belongs
const notes: Record<number, { sessionPracticeId: number; patientPracticeId: number }> = {
  60: { sessionPracticeId: THEIRS, patientPracticeId: THEIRS },
  61: { sessionPracticeId: MINE, patientPracticeId: MINE },
  62: { sessionPracticeId: MINE, patientPracticeId: MINE },
  // Session filed under my practice, but its patient is another practice's.
  63: { sessionPracticeId: MINE, patientPracticeId: THEIRS },
};
const noteIds = (practiceId: number) =>
  Object.entries(notes)
    .filter(([, n]) => n.sessionPracticeId === practiceId && n.patientPracticeId === practiceId)
    .map(([id]) => ({ id: Number(id), subjective: 'synthetic' }));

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
  mockStorage.getSoapNotesForPractice.mockImplementation(async (practiceId: number) => noteIds(practiceId));
  mockStorage.countSoapNotesForPractice.mockImplementation(async (practiceId: number) => noteIds(practiceId).length);
  mockStorage.getSoapNoteOwnership.mockImplementation(async (id: number) => notes[id]);
  // The sign route reads the note's signing state (whose it is, its author,
  // whether it is signed). These fixtures are unsigned notes with no author.
  mockStorage.getSoapNoteSigningState.mockImplementation(async (id: number) =>
    notes[id] ? { ...notes[id], therapistId: null, therapistSignedAt: null, therapistSignedName: null } : undefined,
  );
  // Only the unpatched handler reads the unscoped list; kept answerable so a
  // run against it fails on the missing practice scope, not on the mock.
  mockStorage.getAllSoapNotes.mockImplementation(async () => Object.keys(notes).map((id) => ({ id: Number(id), subjective: 'synthetic' })));
  mockStorage.countAllSoapNotes.mockImplementation(async () => Object.keys(notes).length);
  mockStorage.getUser.mockImplementation(async (id: string) => ({
    id, firstName: 'Syn', lastName: 'Therapist', credentials: 'OTR/L', digitalSignature: 'data:synthetic-signature',
  }));
  mockStorage.signSoapNote.mockImplementation(async (id: number, _practiceId: number, sig: any) => ({
    outcome: 'signed',
    note: { id, ...sig },
  }));
  app = buildApp();
});

// ==================== which handler answers ====================

describe('registration: these paths are answered by the handlers under test', () => {
  it('mounts the router at both prefixes server/routes.ts registers it under', () => {
    expect(registrationOrder()).toEqual(['/api/soap-notes', '/api']);
  });

  /**
   * Source scan of every router server/routes.ts mounts by prefix: for each
   * request below, list every registered route of that method (or all / use)
   * whose full path could match it. Only the handlers under test may, so no
   * router registered earlier answers instead and no router-wide gate sits
   * in front. Regex-based: it sees routes declared with a literal path
   * string, which is how every route file here declares them.
   */
  it('no other registered route can answer these requests', () => {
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
    for (const target of ['/api/soap-notes', '/api/soap-notes/61/sign']) {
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
    const answers = (method: 'get' | 'post', target: string) => {
      const hits: string[] = [];
      for (const mount of mounts) {
        const src = fs.readFileSync(path.join(SERVER_DIR, 'routes', fileOf[mount.name]), 'utf8');
        for (const m of src.matchAll(/router\.(get|post|all|use)\(\s*(['"`])([^'"`]*)\2/g)) {
          if (m[1] !== method && m[1] !== 'all' && m[1] !== 'use') continue;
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
    expect(answers('post', '/api/soap-notes/7/goal-progress')).toEqual(['treatment-plans.ts post /soap-notes/:id/goal-progress @ /api']);

    expect(answers('get', '/api/soap-notes')).toEqual(['soap-notes.ts get / @ /api/soap-notes']);
    expect(answers('post', '/api/soap-notes/61/sign')).toEqual(['soap-notes.ts post /:id/sign @ /api/soap-notes']);
    // The second mount of the same router: the same two handlers, nothing else.
    expect(answers('get', '/api')).toEqual(['soap-notes.ts get / @ /api']);
    expect(answers('post', '/api/61/sign')).toEqual(['soap-notes.ts post /:id/sign @ /api']);
  });
});

// ==================== GET /api/soap-notes ====================

describe('GET /api/soap-notes', () => {
  for (const url of ['/api/soap-notes', '/api']) {
    it(`${url}: reads the caller's practice only, and returns none of another practice's notes`, async () => {
      const res = await request(app).get(url);
      expect(res.status).toBe(200);
      expect(res.body.map((n: any) => n.id).sort()).toEqual([61, 62]);
      expect(mockStorage.getSoapNotesForPractice.mock.calls).toEqual([[MINE, undefined]]);
      // Nothing is loaded for every practice and filtered afterwards.
      expect(mockStorage.getAllSoapNotes).not.toHaveBeenCalled();
      expect(mockStorage.countAllSoapNotes).not.toHaveBeenCalled();
    });
  }

  it("paginated: the page and the total are both taken from the caller's practice", async () => {
    const res = await request(app).get('/api/soap-notes?page=1&limit=1');
    expect(res.status).toBe(200);
    // 2 = the caller's practice's notes; every practice's would be 4.
    expect(res.body.pagination).toMatchObject({ page: 1, limit: 1, total: 2 });
    expect(mockStorage.getSoapNotesForPractice.mock.calls).toEqual([[MINE, { limit: 1, offset: 0 }]]);
    expect(mockStorage.countSoapNotesForPractice.mock.calls).toEqual([[MINE]]);
    expect(mockStorage.getAllSoapNotes).not.toHaveBeenCalled();
    expect(mockStorage.countAllSoapNotes).not.toHaveBeenCalled();
  });

  it('a practiceId in the query string does not change whose notes are read', async () => {
    const res = await request(app).get(`/api/soap-notes?practiceId=${THEIRS}`);
    expect(res.status).toBe(200);
    expect(res.body.map((n: any) => n.id).sort()).toEqual([61, 62]);
    expect(mockStorage.getSoapNotesForPractice.mock.calls).toEqual([[MINE, undefined]]);
  });

  it('a caller with no practice gets no notes', async () => {
    caller = { sub: ME, practiceId: undefined, role: 'therapist', isPlatformAdmin: false };
    const res = await request(app).get('/api/soap-notes');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'User has no practice context' });
    for (const fn of ['getSoapNotesForPractice', 'countSoapNotesForPractice', 'getAllSoapNotes', 'countAllSoapNotes']) {
      expect(mockStorage[fn], fn).not.toHaveBeenCalled();
    }
  });

  it("no platform-admin exemption on this route: a platform admin lists their own practice's notes", async () => {
    caller = { sub: 'platform-admin', practiceId: MINE, role: 'admin', isPlatformAdmin: true };
    const res = await request(app).get(`/api/soap-notes?practiceId=${THEIRS}`);
    expect(res.status).toBe(200);
    expect(res.body.map((n: any) => n.id).sort()).toEqual([61, 62]);
    expect(mockStorage.getSoapNotesForPractice.mock.calls).toEqual([[MINE, undefined]]);
    expect(mockStorage.getAllSoapNotes).not.toHaveBeenCalled();
  });
});

// ==================== POST /api/soap-notes/:id/sign ====================

describe('POST /api/soap-notes/:id/sign', () => {
  const NOT_FOUND = { message: 'SOAP note not found' };
  const expectNothingSigned = () => {
    expect(mockStorage.signSoapNote).not.toHaveBeenCalled();
    expect(mockStorage.getSoapNote).not.toHaveBeenCalled();
  };

  for (const base of ['/api/soap-notes', '/api']) {
    it(`${base}/:id/sign: another practice's note is refused exactly as a nonexistent one, and nothing is signed`, async () => {
      const foreign = await request(app).post(`${base}/60/sign`).send({});
      const missing = await request(app).post(`${base}/${MISSING}/sign`).send({});
      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      expect(foreign.body).toEqual(NOT_FOUND);
      expectNothingSigned();
      // Refused before the signer's own signature data is even looked up.
      expect(mockStorage.getUser).not.toHaveBeenCalled();
    });
  }

  it('a malformed id gets the same answer, without any lookup', async () => {
    for (const id of ['abc', '0', '-1', '1.5', '61abc']) {
      const res = await request(app).post(`/api/soap-notes/${id}/sign`).send({});
      expect(res.status, `id ${id}`).toBe(404);
      expect(res.body).toEqual(NOT_FOUND);
    }
    expect(mockStorage.getSoapNoteSigningState).not.toHaveBeenCalled();
    expectNothingSigned();
  });

  it("a note whose session is filed under the caller's practice but whose patient is another practice's is refused the same way", async () => {
    const res = await request(app).post('/api/soap-notes/63/sign').send({});
    expect(res.status).toBe(404);
    expect(res.body).toEqual(NOT_FOUND);
    expectNothingSigned();
  });

  it('a caller with no signature on file learns nothing about a foreign note: still the not-found answer', async () => {
    mockStorage.getUser.mockResolvedValue({ id: ME, firstName: 'Syn', lastName: 'Therapist', digitalSignature: null });
    const foreign = await request(app).post('/api/soap-notes/60/sign').send({});
    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual(NOT_FOUND);
    expectNothingSigned();
  });

  it('a caller with no practice is refused', async () => {
    caller = { sub: ME, practiceId: undefined, role: 'therapist', isPlatformAdmin: false };
    const res = await request(app).post('/api/soap-notes/61/sign').send({});
    expect(res.status).toBe(404);
    expect(res.body).toEqual(NOT_FOUND);
    expectNothingSigned();
  });

  it('no platform-admin exemption on this route: a platform admin cannot sign a note of another practice', async () => {
    caller = { sub: 'platform-admin', practiceId: MINE, role: 'admin', isPlatformAdmin: true };
    const res = await request(app).post(`/api/soap-notes/60/sign?practiceId=${THEIRS}`).send({});
    expect(res.status).toBe(404);
    expect(res.body).toEqual(NOT_FOUND);
    expectNothingSigned();
  });

  it('same practice: the note is signed by the authenticated user with the signature on their own account', async () => {
    const res = await request(app)
      .post('/api/soap-notes/61/sign')
      .set('x-forwarded-for', '198.51.100.7')
      // Nothing about the signer is taken from the body.
      .send({ therapistId: 'someone-else', therapistSignature: 'data:forged', therapistSignedName: 'Forged Name' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ message: 'SOAP note signed successfully', signedBy: 'Syn Therapist' });

    expect(mockStorage.getUser.mock.calls).toEqual([[ME]]);
    expect(mockStorage.signSoapNote).toHaveBeenCalledTimes(1);
    const [id, practiceId, signature] = mockStorage.signSoapNote.mock.calls[0];
    expect(id).toBe(61);
    // The write is asked for this note in the caller's own practice.
    expect(practiceId).toBe(MINE);
    expect(signature).toMatchObject({
      therapistId: ME,
      therapistSignature: 'data:synthetic-signature',
      therapistSignedName: 'Syn Therapist',
      therapistCredentials: 'OTR/L',
      signatureIpAddress: '198.51.100.7',
    });
    expect(signature.therapistSignedAt).toBeInstanceOf(Date);
  });

  it('same practice, unchanged validation: no signature on file still answers 400 and signs nothing', async () => {
    mockStorage.getUser.mockResolvedValue({ id: ME, firstName: 'Syn', lastName: 'Therapist', digitalSignature: null });
    const res = await request(app).post('/api/soap-notes/61/sign').send({});
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/No signature on file/);
    expect(mockStorage.signSoapNote).not.toHaveBeenCalled();
  });

  it('same practice, unchanged validation: a signer whose account cannot be found still answers 404 "Therapist not found"', async () => {
    mockStorage.getUser.mockResolvedValue(undefined);
    const res = await request(app).post('/api/soap-notes/61/sign').send({});
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Therapist not found' });
    expect(mockStorage.signSoapNote).not.toHaveBeenCalled();
  });
});
