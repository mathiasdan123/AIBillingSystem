/**
 * Practice scope on the list of SOAP notes awaiting the caller's co-signature:
 *
 *   GET /api/soap-notes/pending-cosign   (routes/soap-notes.ts)
 *
 * The list was built from the supervisor link alone: every pending note whose
 * therapist names the caller as supervisor, whatever practice the note sits
 * in. These tests expect the route to ask storage for the caller's own
 * practice only, to answer a caller with no practice without reading
 * anything, and to keep returning the caller's own pending notes unchanged.
 *
 * routes/soap-notes.ts is registered twice (at /api/soap-notes and at /api),
 * so the same handler also answers GET /api/pending-cosign; both are
 * exercised.
 *
 * MOCKED here so this runs under plain `npm test`: storage, the database, the
 * logger, the billing accuracy review module (imported by the router, never
 * called by this route) and isAuthenticated -- the stand-in sets the same
 * request shape the real one leaves behind (req.user.claims.sub plus
 * userPracticeId / userRole / isPlatformAdmin). Because storage is mocked,
 * this file checks what the ROUTE asks for and returns; the query that
 * applies the supervisor, pending-status and practice conditions is only
 * exercised in soapPendingCosignScope.integration.test.ts (real PostgreSQL,
 * real password login, real isAuthenticated). The global /api middleware
 * (audit, MFA, rate limiting) is not mounted.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import * as fs from 'fs';
import * as path from 'path';

const { mockStorage } = vi.hoisted(() => {
  const names = ['getPendingCosignNotes', 'getSoapNoteOwnership', 'getSoapNote', 'getUser', 'updateSoapNoteCosignStatus'];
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
const SOMEONE_ELSE = 'supervisor-2';

// Pending notes, by the supervisor of the note's therapist and the practice the note sits in.
const pending = [
  { id: 70, supervisor: ME, practice: MINE },
  { id: 71, supervisor: ME, practice: MINE },
  // Another practice's note whose therapist names me as supervisor.
  { id: 80, supervisor: ME, practice: THEIRS },
  { id: 90, supervisor: SOMEONE_ELSE, practice: MINE },
];
const record = (id: number) => ({ id, sessionId: id + 1000, subjective: 'synthetic', cosignStatus: 'pending', therapistId: 'synthetic-therapist' });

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
const ids = (res: request.Response) => (res.body as Array<{ id: number }>).map((n) => n.id).sort((a, b) => a - b);

beforeEach(() => {
  vi.clearAllMocks();
  caller = { sub: ME, practiceId: MINE, role: 'therapist', isPlatformAdmin: false };
  // Stands in for the query: the supervisor link always, the practice only
  // when the route passes one. The unpatched route passes none, so a run
  // against it returns note 80 and fails on the exclusion assertions, not on
  // the mock.
  mockStorage.getPendingCosignNotes.mockImplementation(async (supervisorId: string, practiceId?: number) =>
    pending
      .filter((n) => n.supervisor === supervisorId && (practiceId === undefined || n.practice === practiceId))
      .map((n) => record(n.id)),
  );
  app = buildApp();
});

// ==================== which handler answers ====================

describe('registration: this path is answered by the handler under test', () => {
  it('mounts the router at both prefixes server/routes.ts registers it under', () => {
    expect(registrationOrder()).toEqual(['/api/soap-notes', '/api']);
  });

  /**
   * Source scan of every router server/routes.ts mounts by prefix: list every
   * registered GET / all / use route whose full path could match the request.
   * Only the handler under test may, so no router registered earlier answers
   * instead and no router-wide gate sits in front. Regex-based: it sees
   * routes declared with a literal path string, which is how every route
   * file here declares them.
   */
  it('no other registered route can answer the pending co-sign list', () => {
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
    for (const prefix of financialPrefixes) {
      expect('/api/soap-notes/pending-cosign'.startsWith(prefix), `${prefix} gates the list`).toBe(false);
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

    expect(answers('get', '/api/soap-notes/pending-cosign')).toEqual(['soap-notes.ts get /pending-cosign @ /api/soap-notes']);
    // The second mount of the same router: the same handler, nothing else.
    expect(answers('get', '/api/pending-cosign')).toEqual(['soap-notes.ts get /pending-cosign @ /api']);
  });
});

// ==================== GET /api/soap-notes/pending-cosign ====================

describe('GET /api/soap-notes/pending-cosign', () => {
  for (const url of ['/api/soap-notes/pending-cosign', '/api/pending-cosign']) {
    it(`${url}: asks for the caller's own practice, and returns none of another practice's notes`, async () => {
      const res = await request(app).get(url);
      expect(res.status).toBe(200);
      // 80 is pending under the same supervisor but sits in another practice.
      expect(ids(res)).toEqual([70, 71]);
      expect(mockStorage.getPendingCosignNotes.mock.calls).toEqual([[ME, MINE]]);
    });
  }

  it('the records come back as storage returned them (response shape unchanged)', async () => {
    const res = await request(app).get('/api/soap-notes/pending-cosign');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([record(70), record(71)]);
  });

  it('nothing in the query string changes whose list or which practice is read', async () => {
    const res = await request(app).get(`/api/soap-notes/pending-cosign?practiceId=${THEIRS}&supervisorId=${SOMEONE_ELSE}`);
    expect(res.status).toBe(200);
    expect(ids(res)).toEqual([70, 71]);
    expect(mockStorage.getPendingCosignNotes.mock.calls).toEqual([[ME, MINE]]);
  });

  it('a supervisor with nothing pending in their practice gets an empty list', async () => {
    caller = { sub: 'supervisor-3', practiceId: MINE, role: 'therapist', isPlatformAdmin: false };
    const res = await request(app).get('/api/soap-notes/pending-cosign');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it('a caller with no practice gets the same refusal as the note list, and nothing is read', async () => {
    caller = { sub: ME, practiceId: undefined, role: 'therapist', isPlatformAdmin: false };
    for (const url of ['/api/soap-notes/pending-cosign', '/api/pending-cosign']) {
      const res = await request(app).get(url);
      expect(res.status, url).toBe(400);
      expect(res.body).toEqual({ error: 'User has no practice context' });
    }
    expect(mockStorage.getPendingCosignNotes).not.toHaveBeenCalled();
  });

  it("no platform-admin exemption on this route: a platform admin's list is their own practice's too", async () => {
    caller = { sub: ME, practiceId: MINE, role: 'admin', isPlatformAdmin: true };
    const res = await request(app).get(`/api/soap-notes/pending-cosign?practiceId=${THEIRS}`);
    expect(res.status).toBe(200);
    expect(ids(res)).toEqual([70, 71]);
    expect(mockStorage.getPendingCosignNotes.mock.calls).toEqual([[ME, MINE]]);
  });

  it('a request with no authenticated user id still answers 401 and reads nothing', async () => {
    caller = { sub: undefined, practiceId: MINE, role: 'therapist', isPlatformAdmin: false };
    const res = await request(app).get('/api/soap-notes/pending-cosign');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ message: 'Unauthorized' });
    expect(mockStorage.getPendingCosignNotes).not.toHaveBeenCalled();
  });
});
