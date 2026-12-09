/**
 * Which practice the session, clinical and intervention template route files
 * act in, now that they use the shared helper (utils/practiceScope.ts): the
 * caller's own, for every caller.
 *
 * A practice named in the request, in the query string or the body, does not
 * change the practice a route acts in, and a caller with no practice gets no
 * data and causes no write: no route here acts in some default practice.
 *
 * MOCKED so this runs under plain `npm test`: storage (every method is a
 * recording stand-in), the database handle (which records the conditions and
 * rows it is handed and answers with the rows a test sets), the two progress
 * services, and isAuthenticated -- the stand-in sets the request shape the
 * real one leaves behind and does NOT apply the real one's no-practice check,
 * so what is tested here is each route's own behavior. The real middleware
 * and the database are exercised in practiceResolverScope.integration.test.ts.
 *
 * Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const { storageFns, storageImpl, services, dbState } = vi.hoisted(() => ({
  storageFns: {} as Record<string, any>,
  storageImpl: {} as Record<string, (...args: any[]) => any>,
  services: { getPatientProgress: vi.fn(), getActivityProgress: vi.fn() } as Record<string, any>,
  dbState: { ops: [] as string[], handed: [] as any[], rows: [] as any[] },
}));

/** What a storage method answers when a test has not said otherwise. */
const defaultAnswer = (name: string, args: any[]): any => {
  if (/Stats$/.test(name)) return {};
  if (/^get/.test(name) && /(s|Review|Category)$/.test(name)) return [];
  if (/^(create|upsert|update)/.test(name)) {
    const row = [...args].reverse().find((a) => a && typeof a === 'object' && !Array.isArray(a)) ?? {};
    return { id: 31, ...row };
  }
  return undefined;
};

vi.mock('../storage', () => ({
  storage: new Proxy({}, {
    get: (_t, name: string) => {
      if (!storageFns[name]) {
        storageFns[name] = vi.fn(async (...args: any[]) =>
          storageImpl[name] ? storageImpl[name](...args) : defaultAnswer(name, args));
      }
      return storageFns[name];
    },
  }),
}));
vi.mock('../db', () => {
  const link = (): any => new Proxy(function () {}, {
    get: (_t, prop) => {
      if (prop === 'then') return (resolve: any) => resolve(dbState.rows);
      return (...args: any[]) => {
        if (prop === 'where' || prop === 'values' || prop === 'set') dbState.handed.push(...args);
        return link();
      };
    },
  });
  const db = new Proxy({}, { get: (_t, op: string) => () => { dbState.ops.push(op); return link(); } });
  return { db, pool: null, getDb: async () => db, getPool: () => null, dbReady: Promise.resolve() };
});
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../services/patientProgressService', () => ({ getPatientProgress: services.getPatientProgress }));
vi.mock('../services/activityProgressService', () => ({ getActivityProgress: services.getActivityProgress }));

let caller: { sub: string; practiceId?: number | null; role: string; isPlatformAdmin: boolean };
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: caller.sub } };
    req.userPracticeId = caller.practiceId ?? undefined;
    req.userRole = caller.role;
    req.isPlatformAdmin = caller.isPlatformAdmin;
    next();
  },
}));

import clinicalRouter from '../routes/clinical';
import sessionsRouter from '../routes/sessions';
import soapInterventionTemplatesRouter from '../routes/soap-intervention-templates';

const OWN = 22;
const OTHER = 11;
const RECORD = 7; // id of a record reached by id
const PATIENT = 5;
const CODE = 3; // id of a row in the shared procedure code catalog

const as = (role: string, practiceId: number | null, isPlatformAdmin = false) => {
  caller = { sub: 'caller', practiceId, role, isPlatformAdmin };
  storageImpl.getUser = async () => ({ id: 'caller', email: 'caller@synthetic.test', firstName: 'Syn', lastName: 'Caller', practiceId, role });
};

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api', clinicalRouter);
  app.use('/api', sessionsRouter);
  app.use('/api/soap-intervention-templates', soapInterventionTemplatesRouter);
  return app;
}

/** Every practice id the database handle was handed: in a row to write, or bound into a condition. */
const practicesHandedToDb = (): number[] => {
  const out: number[] = [];
  const walk = (node: any): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (Array.isArray(node.queryChunks)) return walk(node.queryChunks);
    if ('encoder' in node && typeof node.value === 'number') out.push(node.value);
  };
  for (const handed of dbState.handed) {
    if (handed && typeof handed.practiceId === 'number') out.push(handed.practiceId);
    else walk(handed);
  }
  return out;
};

/** Storage methods that look a record up by its own id; their numeric argument is not a practice. */
const BY_RECORD_ID = /^(getUser|getPatient|getTreatmentSession|getSoapNoteBySession)$/;

/** Every number that reached storage or the database as a practice. */
const practicesAskedFor = (): number[] => {
  const out: number[] = [...practicesHandedToDb()];
  for (const [name, fn] of Object.entries(storageFns)) {
    for (const call of fn.mock.calls) {
      for (const arg of call) {
        if (typeof arg === 'number' && !BY_RECORD_ID.test(name)) out.push(arg);
        else if (arg && typeof arg === 'object' && typeof arg.practiceId === 'number') out.push(arg.practiceId);
      }
    }
  }
  return out;
};

const ANY = ['admin', 'therapist', 'billing'];
const FINANCIAL = ['admin', 'billing'];
const ADMIN = ['admin'];
const SESSION = { sessionDate: '2027-01-11', duration: 45, cptCodeId: CODE, units: 1, status: 'completed' };

type Send = (app: Express, named: number) => request.Test;
type Case = [string, string[], Send];
const q = (n: number) => `practiceId=${n}`;

/**
 * Routes that hand the practice to storage or the database. Each request
 * names another practice in the query string and, where there is a body, in
 * the body too. Record ids in the paths are not practice ids.
 */
const CASES: Case[] = [
  // sessions.ts
  ['GET /api/cpt-codes', ANY, (a, n) => request(a).get(`/api/cpt-codes?${q(n)}`)],
  ['POST /api/cpt-codes/accept-defaults', FINANCIAL, (a, n) => request(a).post(`/api/cpt-codes/accept-defaults?${q(n)}`).send({ practiceId: n })],
  ['PATCH /api/cpt-codes/:id', FINANCIAL, (a, n) => request(a).patch(`/api/cpt-codes/${CODE}?${q(n)}`).send({ baseRate: '150.00', practiceId: n })],
  ['PATCH /api/cpt-codes/:id (clearing)', FINANCIAL, (a, n) => request(a).patch(`/api/cpt-codes/${CODE}?${q(n)}`).send({ baseRate: null, practiceId: n })],
  ['POST /api/sessions', ANY, (a, n) => request(a).post(`/api/sessions?${q(n)}`).send({ ...SESSION, patientId: PATIENT, practiceId: n })],
  ['GET /api/sessions/unbilled', ANY, (a, n) => request(a).get(`/api/sessions/unbilled?${q(n)}`)],
  // clinical.ts
  ['GET /api/treatment-plans', ANY, (a, n) => request(a).get(`/api/treatment-plans?${q(n)}`)],
  ['GET /api/treatment-plans/stats', ANY, (a, n) => request(a).get(`/api/treatment-plans/stats?${q(n)}`)],
  ['GET /api/treatment-plans/needs-review', ANY, (a, n) => request(a).get(`/api/treatment-plans/needs-review?daysAhead=14&${q(n)}`)],
  ['GET /api/outcome-measures/templates', ANY, (a, n) => request(a).get(`/api/outcome-measures/templates?${q(n)}`)],
  ['GET /api/outcome-measures/templates/category/:category', ANY, (a, n) => request(a).get(`/api/outcome-measures/templates/category/anxiety?${q(n)}`)],
  ['POST /api/outcome-measures/templates', ANY, (a, n) => request(a).post(`/api/outcome-measures/templates?${q(n)}`).send({ name: 'Synthetic', category: 'anxiety', practiceId: n })],
  ['GET /api/outcome-measures/assessments', ANY, (a, n) => request(a).get(`/api/outcome-measures/assessments?${q(n)}`)],
  ['GET /api/outcome-measures/stats', ANY, (a, n) => request(a).get(`/api/outcome-measures/stats?${q(n)}`)],
  ['GET /api/assessment-schedules/due', ANY, (a, n) => request(a).get(`/api/assessment-schedules/due?${q(n)}`)],
  // soap-intervention-templates.ts
  ['GET /api/soap-intervention-templates', ANY, (a, n) => request(a).get(`/api/soap-intervention-templates?${q(n)}`)],
  ['POST /api/soap-intervention-templates', ADMIN, (a, n) => request(a).post(`/api/soap-intervention-templates?${q(n)}`).send({ category: 'Synthetic', name: 'Synthetic activity', practiceId: n })],
];

/**
 * Routes that load a record through storage and compare its practice to the
 * caller's. [name, loader storage method, the record, request, storage
 * methods that must not run when the record is another practice's].
 */
type ByIdCase = [string, string, Record<string, unknown>, Send, string[]];
const BY_ID: ByIdCase[] = [
  ['POST /api/sessions/:id/generate-claim', 'getTreatmentSession', { patientId: PATIENT, cptCodeId: CODE, units: 1, sessionDate: '2027-01-11' },
    (a, n) => request(a).post(`/api/sessions/${RECORD}/generate-claim?${q(n)}`).send({ practiceId: n }),
    ['getClaims', 'createClaim', 'createClaimWithLineItems', 'createClaimLineItem']],
  ['GET /api/patients/:id/progress', 'getPatient', { firstName: 'Syn', lastName: 'Thetic' },
    (a, n) => request(a).get(`/api/patients/${PATIENT}/progress?${q(n)}`), []],
];

/** Intervention template rows are loaded straight from the database: [name, request, the write it would make]. */
const TEMPLATE_BY_ID: Array<[string, Send, string]> = [
  ['PATCH /api/soap-intervention-templates/:id', (a, n) => request(a).patch(`/api/soap-intervention-templates/${RECORD}?${q(n)}`).send({ name: 'Renamed', practiceId: n }), 'update'],
  ['DELETE /api/soap-intervention-templates/:id', (a, n) => request(a).delete(`/api/soap-intervention-templates/${RECORD}?${q(n)}`), 'delete'],
];

const CALLERS: Array<[string, string, boolean]> = [
  ['an ordinary admin', 'admin', false],
  ['a therapist', 'therapist', false],
  ['a billing user', 'billing', false],
  ['a platform admin', 'admin', true],
];

function resetMocks() {
  for (const fn of Object.values(storageFns)) fn.mockClear();
  for (const key of Object.keys(storageImpl)) delete storageImpl[key];
  dbState.ops = [];
  dbState.handed = [];
  dbState.rows = [];
  services.getPatientProgress.mockReset().mockResolvedValue({ goals: [], outcomeMeasures: [] });
  services.getActivityProgress.mockReset().mockResolvedValue([]);
  storageImpl.getPatient = async (id: number) => ({ id, practiceId: caller?.practiceId ?? OWN, firstName: 'Syn', lastName: 'Thetic' });
  storageImpl.getCptCodes = async () => [{ id: CODE, code: '97530', description: 'Synthetic procedure', baseRate: '100.00' }];
  storageImpl.resolvePracticeCptRate = async () => '120.00';
}

const called = (name: string) => (storageFns[name]?.mock.calls.length ?? 0);

describe('session, clinical and intervention template route files on the shared practice helper', () => {
  let app: Express;

  beforeEach(() => {
    resetMocks();
    app = buildApp();
  });

  describe("act in the caller's own practice, whatever practice the request names", () => {
    for (const [name, roles, send] of CASES) {
      it(name, async () => {
        for (const [who, role, platform] of CALLERS) {
          for (const named of [OTHER, 1]) {
            resetMocks();
            as(role, OWN, platform);
            const res = await send(app, named);
            const label = `${who} naming ${named}`;
            if (!roles.includes(role)) {
              expect(res.status, label).toBe(403);
              expect(practicesAskedFor(), label).toEqual([]);
              continue;
            }
            expect(res.status, label).toBeLessThan(300);
            expect(practicesAskedFor(), label).toContain(OWN);
            expect(practicesAskedFor(), label).not.toContain(OTHER);
            expect(practicesAskedFor(), label).not.toContain(1);
          }
        }
      });
    }
  });

  describe('a caller who belongs to no practice gets no data and causes no write, and nothing is asked of any practice', () => {
    for (const [name, , send] of CASES) {
      it(name, async () => {
        for (const [who, role, platform] of CALLERS) {
          for (const named of [OTHER, 1]) {
            resetMocks();
            as(role, null, platform);
            const res = await send(app, named);
            const label = `${who} with no practice naming ${named}`;
            expect(res.status, label).toBeGreaterThanOrEqual(400);
            expect(practicesAskedFor(), label).toEqual([]);
            expect(dbState.ops, label).toEqual([]);
          }
        }
      });
    }
  });

  describe('the session lists hold only the caller\'s own practice\'s sessions, whatever practice the request names', () => {
    // These two ask storage for one practice's sessions. The stand-in ignores the
    // practice it is asked for, so the row check in the route is exercised too.
    const everySession = [OWN, OTHER, 1].map((practiceId, i) => ({ id: 40 + i, practiceId, patientId: PATIENT, status: 'completed', cptCodeId: CODE }));
    for (const url of ['/api/sessions', '/api/sessions/unbilled']) {
      it(`GET ${url}`, async () => {
        for (const [who, role, platform] of CALLERS) {
          for (const named of [OTHER, 1]) {
            resetMocks();
            as(role, OWN, platform);
            storageImpl.getTreatmentSessions = async () => everySession;
            const res = await request(app).get(`${url}?${q(named)}`);
            const label = `${who} naming ${named}`;
            expect(res.status, label).toBe(200);
            expect(res.body.map((s: any) => s.practiceId), label).toEqual([OWN]);
            expect(storageFns.getTreatmentSessions.mock.calls.map((c: any[]) => c[0]), label).toEqual([OWN]);
            expect(storageFns.getAllSessions?.mock.calls.length ?? 0, label).toBe(0);

            resetMocks();
            as(role, null, platform);
            storageImpl.getTreatmentSessions = async () => everySession;
            const none = await request(app).get(`${url}?${q(named)}`);
            expect(none.status, `${label}, no practice`).toBeGreaterThanOrEqual(400);
            expect(JSON.stringify(none.body), `${label}, no practice`).not.toContain('practiceId');
            expect(storageFns.getTreatmentSessions?.mock.calls.length ?? 0, `${label}, no practice`).toBe(0);
          }
        }
      });
    }
  });

  describe("a record reached by id is the caller's own practice's, whatever practice the request names", () => {
    for (const [name, loader, record, send, writes] of BY_ID) {
      it(name, async () => {
        for (const [who, role, platform] of CALLERS) {
          // The record belongs to the practice the request names: refused, exactly as a missing record.
          resetMocks();
          as(role, OWN, platform);
          storageImpl[loader] = async () => undefined;
          const missing = await send(app, OTHER);
          expect(missing.status, `${who}: missing`).toBe(404);

          resetMocks();
          as(role, OWN, platform);
          storageImpl[loader] = async (id: number) => ({ id, practiceId: OTHER, ...record });
          const elsewhere = await send(app, OTHER);
          expect(elsewhere.status, `${who}: another practice's`).toBe(404);
          expect(elsewhere.body, who).toEqual(missing.body);
          for (const w of writes) expect(called(w), `${who}: ${w}`).toBe(0);
          expect(services.getPatientProgress, who).not.toHaveBeenCalled();

          // The caller's own record is reached, and naming another practice does not get in the way.
          resetMocks();
          as(role, OWN, platform);
          storageImpl[loader] = async (id: number) => ({ id, practiceId: OWN, ...record });
          const own = await send(app, OTHER);
          expect(own.status, `${who}: own`).toBe(200);
          expect(practicesAskedFor(), who).not.toContain(OTHER);

          // A caller with no practice reaches nothing.
          resetMocks();
          as(role, null, platform);
          storageImpl[loader] = async (id: number) => ({ id, practiceId: OTHER, ...record });
          const none = await send(app, OTHER);
          expect(none.status, `${who}: no practice`).toBeGreaterThanOrEqual(400);
          for (const w of writes) expect(called(w), `${who}: no practice ${w}`).toBe(0);
          expect(services.getPatientProgress, `${who}: no practice`).not.toHaveBeenCalled();
        }
      });
    }

    it('a claim generated from a session is filed in the caller\'s own practice', async () => {
      for (const [who, role, platform] of CALLERS) {
        resetMocks();
        as(role, OWN, platform);
        storageImpl.getTreatmentSession = async (id: number) => ({ id, practiceId: OWN, patientId: PATIENT, cptCodeId: CODE, units: 1, sessionDate: '2027-01-11' });
        const res = await request(app).post(`/api/sessions/${RECORD}/generate-claim?${q(OTHER)}`).send({ practiceId: OTHER });
        expect(res.status, who).toBe(200);
        expect(storageFns.getClaims.mock.calls, who).toEqual([[OWN]]);
        expect(storageFns.createClaim.mock.calls[0][0], who).toMatchObject({ practiceId: OWN, patientId: PATIENT, sessionId: RECORD });
      }
    });

    for (const [name, send, write] of TEMPLATE_BY_ID) {
      it(name, async () => {
        const row = (practiceId: number | null) => [{ id: RECORD, practiceId, category: 'Synthetic', name: 'Synthetic activity', isActive: true }];
        for (const [who, , platform] of CALLERS.filter(([, role]) => role === 'admin')) {
          // Another practice's row, the row of the practice the request names, and a shared default: none is changed.
          // Another practice's row reads like one that does not exist; a shared default says what it is.
          for (const [what, practiceId] of [['the named practice\'s', OTHER], ['practice 1\'s', 1], ['a shared default', null]] as const) {
            resetMocks();
            as('admin', OWN, platform);
            dbState.rows = row(practiceId);
            const res = await send(app, practiceId ?? OTHER);
            expect(res.status, `${who}: ${what}`).toBe(practiceId === null ? 403 : 404);
            if (practiceId !== null) expect(res.body, `${who}: ${what}`).toEqual({ message: 'Not found' });
            expect(dbState.ops, `${who}: ${what}`).toEqual(['select']);
          }

          // The caller's own row is changed, and naming another practice does not get in the way.
          resetMocks();
          as('admin', OWN, platform);
          dbState.rows = row(OWN);
          const own = await send(app, OTHER);
          expect(own.status, `${who}: own`).toBe(200);
          expect(dbState.ops, `${who}: own`).toEqual(['select', write]);

          // A caller with no practice reaches nothing, whatever practice is named.
          for (const named of [OTHER, 1]) {
            resetMocks();
            as('admin', null, platform);
            dbState.rows = row(named);
            const none = await send(app, named);
            expect(none.status, `${who}: no practice naming ${named}`).toBeGreaterThanOrEqual(400);
            expect(dbState.ops, `${who}: no practice naming ${named}`).toEqual([]);
          }
        }
        // Only an admin may change the library at all.
        for (const role of ['therapist', 'billing']) {
          resetMocks();
          as(role, OWN);
          dbState.rows = row(OWN);
          expect((await send(app, OTHER)).status, role).toBe(403);
          expect(dbState.ops, role).toEqual([]);
        }
      });
    }
  });

  describe('publishing an outcome measure template for every practice', () => {
    const publish = () => request(app).post(`/api/outcome-measures/templates?${q(OTHER)}`).send({ name: 'Synthetic', category: 'anxiety', systemWide: true, practiceId: OTHER });

    it('stays a platform admin function: the template is stored with no practice', async () => {
      as('admin', OWN, true);
      expect((await publish()).status).toBe(201);
      expect(storageFns.createOutcomeMeasureTemplate.mock.calls[0][0].practiceId).toBeNull();
    });

    it("is not open to anyone else: the template is stored in the caller's own practice", async () => {
      for (const role of ANY) {
        resetMocks();
        as(role, OWN);
        expect((await publish()).status, role).toBe(201);
        expect(storageFns.createOutcomeMeasureTemplate.mock.calls[0][0].practiceId, role).toBe(OWN);
      }
    });
  });
});
