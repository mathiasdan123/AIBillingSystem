/**
 * Practice scope on the incident record routes, three route files that act on
 * the same table:
 *
 *   routes/breach-management.ts        /api/breach-management/incidents[/:id[/notify-*]]
 *   routes/breachNotificationRoutes.ts /api/admin/breach-incidents[/:id[/notify]]
 *   routes/compliance.ts               /api/compliance/breach-incidents[/:id[/notify]]
 *
 * An incident reached by id is acted on only when it belongs to the caller's
 * practice (platform admin exempt). A record of another practice is answered
 * exactly like one that does not exist, and nothing else about it is read,
 * written or audited. Creates and lists act in the caller's own practice
 * whatever practice the request names; only a platform admin may name one.
 *
 * MOCKED here so this runs under plain `npm test`: storage, audit logging,
 * outbound email and isAuthenticated -- the stand-in sets the same request
 * shape the real one leaves behind (req.user.claims.sub plus userPracticeId /
 * userRole / isPlatformAdmin). The admin guard in each file still runs for
 * real against the mocked storage.getUser. What the database holds afterwards
 * is checked in incidentRoutesOwnership.integration.test.ts.
 *
 * Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const { mockStorage, mockEmail, mockAudit } = vi.hoisted(() => {
  const names = [
    'getUser', 'getPractice', 'getBreachIncident', 'getBreachIncidentsByPractice',
    'createBreachIncident', 'updateBreachIncident',
  ];
  const mockStorage: Record<string, any> = {};
  for (const n of names) mockStorage[n] = vi.fn();
  const mockEmail = {
    sendBreachNotificationAlert: vi.fn(),
    sendPatientBreachNotification: vi.fn(),
    generateStateAgNotificationLetter: vi.fn(() => 'synthetic letter'),
    generateHhsReportData: vi.fn(() => ({ synthetic: true })),
  };
  const mockAudit = { logAuditEvent: vi.fn() };
  return { mockStorage, mockEmail, mockAudit };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../email', () => mockEmail);
vi.mock('../middleware/auditMiddleware', () => mockAudit);
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

let caller: { sub: string; practiceId?: number; role: string; isPlatformAdmin: boolean };
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: caller.sub } };
    req.userPracticeId = caller.practiceId;
    req.userRole = caller.role;
    req.isPlatformAdmin = caller.isPlatformAdmin;
    next();
  },
}));

import { registerBreachManagementRoutes } from '../routes/breach-management';
import { registerBreachNotificationRoutes } from '../routes/breachNotificationRoutes';
import { registerComplianceRoutes } from '../routes/compliance';

const PRACTICE_A = 11;
const PRACTICE_B = 22;
const INCIDENT_A = 101;
const INCIDENT_B = 202;
const MISSING = 909;
const NOT_FOUND = { error: 'Breach incident not found' };

function incident(id: number, practiceId: number) {
  return {
    id, practiceId, discoveredAt: new Date('2026-01-02T00:00:00Z'), breachDate: null,
    description: 'synthetic description', breachType: 'other', affectedIndividualsCount: 3,
    phiInvolved: null, phiTypesInvolved: null, riskAssessment: 'low', notificationStatus: 'pending',
    notifiedIndividualsAt: null, notifiedHhsAt: null, notifiedMediaAt: null, notifiedStateAgAt: null,
    notificationDeadline: null, remediationSteps: null, mitigationSteps: null, status: 'detected',
    requiresMediaNotification: false, stateJurisdictions: null, hhsReportData: null, createdBy: 'admin-a',
  };
}
const incidents: Record<number, any> = { [INCIDENT_A]: incident(INCIDENT_A, PRACTICE_A), [INCIDENT_B]: incident(INCIDENT_B, PRACTICE_B) };

const users: Record<string, any> = {
  'admin-a': { id: 'admin-a', email: 'admin-a@synthetic.test', practiceId: PRACTICE_A, role: 'admin' },
  'therapist-a': { id: 'therapist-a', email: 'therapist-a@synthetic.test', practiceId: PRACTICE_A, role: 'therapist' },
  'admin-b': { id: 'admin-b', email: 'admin-b@synthetic.test', practiceId: PRACTICE_B, role: 'admin' },
  'platform': { id: 'platform', email: 'platform-admin@synthetic.test', practiceId: PRACTICE_B, role: 'admin' },
  'no-practice': { id: 'no-practice', email: 'no-practice@synthetic.test', practiceId: null, role: 'admin' },
};
const asAdminA = () => { caller = { sub: 'admin-a', practiceId: PRACTICE_A, role: 'admin', isPlatformAdmin: false }; };
const asTherapistA = () => { caller = { sub: 'therapist-a', practiceId: PRACTICE_A, role: 'therapist', isPlatformAdmin: false }; };
const asAdminB = () => { caller = { sub: 'admin-b', practiceId: PRACTICE_B, role: 'admin', isPlatformAdmin: false }; };
const asPlatform = () => { caller = { sub: 'platform', practiceId: PRACTICE_B, role: 'admin', isPlatformAdmin: true }; };
const asNoPractice = () => { caller = { sub: 'no-practice', practiceId: undefined, role: 'admin', isPlatformAdmin: false }; };

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  registerBreachManagementRoutes(app);
  registerBreachNotificationRoutes(app);
  registerComplianceRoutes(app);
  return app;
}

type Send = (app: Express, id: number | string) => request.Test;
/** Every route that acts on one incident by id, across the three files. */
const ID_ROUTES: Array<[string, Send]> = [
  ['GET /api/breach-management/incidents/:id', (a, id) => request(a).get(`/api/breach-management/incidents/${id}`)],
  ['PATCH /api/breach-management/incidents/:id', (a, id) => request(a).patch(`/api/breach-management/incidents/${id}`).send({ status: 'investigating' })],
  ['POST /api/breach-management/incidents/:id/notify-individuals', (a, id) => request(a).post(`/api/breach-management/incidents/${id}/notify-individuals`).send({})],
  ['POST /api/breach-management/incidents/:id/notify-hhs', (a, id) => request(a).post(`/api/breach-management/incidents/${id}/notify-hhs`).send({})],
  ['POST /api/breach-management/incidents/:id/notify-state-ag', (a, id) => request(a).post(`/api/breach-management/incidents/${id}/notify-state-ag`).send({ stateName: 'Synthetic State' })],
  ['POST /api/breach-management/incidents/:id/notify-media', (a, id) => request(a).post(`/api/breach-management/incidents/${id}/notify-media`).send({})],
  ['GET /api/admin/breach-incidents/:id', (a, id) => request(a).get(`/api/admin/breach-incidents/${id}`)],
  ['PATCH /api/admin/breach-incidents/:id', (a, id) => request(a).patch(`/api/admin/breach-incidents/${id}`).send({ status: 'investigating' })],
  ['POST /api/admin/breach-incidents/:id/notify', (a, id) => request(a).post(`/api/admin/breach-incidents/${id}/notify`).send({ notifyType: 'hhs' })],
  ['PUT /api/compliance/breach-incidents/:id', (a, id) => request(a).put(`/api/compliance/breach-incidents/${id}`).send({ status: 'investigating' })],
  ['POST /api/compliance/breach-incidents/:id/notify', (a, id) => request(a).post(`/api/compliance/breach-incidents/${id}/notify`).send({ notifyType: 'hhs' })],
];

/** Everything a refused request must not do: write, load the practice, mail, or audit. */
function expectNothingBeyondLookup() {
  for (const name of ['createBreachIncident', 'updateBreachIncident', 'getPractice']) {
    expect(mockStorage[name], name).not.toHaveBeenCalled();
  }
  for (const [name, fn] of Object.entries(mockEmail)) expect(fn, name).not.toHaveBeenCalled();
  expect(mockAudit.logAuditEvent).not.toHaveBeenCalled();
}
/** The lookup itself only ever asked for the id in the URL. */
function expectLookupOnlyOf(id: number) {
  for (const call of mockStorage.getBreachIncident.mock.calls) expect(call).toEqual([id]);
}

const MALFORMED_IDS = ['abc', '0', '-1', '1.5', '1e3', '0x10', '99999999999', '101abc'];

describe('incident record routes: practice scope', () => {
  let app: Express;

  beforeEach(() => {
    vi.clearAllMocks();
    mockStorage.getUser.mockImplementation(async (id: string) => users[id]);
    mockStorage.getPractice.mockImplementation(async (id: number) => ({ id, name: `Synthetic ${id}`, email: 'practice@synthetic.test', phone: '', address: '' }));
    mockStorage.getBreachIncident.mockImplementation(async (id: number) => incidents[id]);
    mockStorage.getBreachIncidentsByPractice.mockImplementation(async (practiceId: number) =>
      Object.values(incidents).filter((i) => i.practiceId === practiceId));
    mockStorage.createBreachIncident.mockImplementation(async (data: any) => ({ id: 303, ...data }));
    mockStorage.updateBreachIncident.mockImplementation(async (id: number, data: any) => ({ ...incidents[id], ...data }));
    mockAudit.logAuditEvent.mockResolvedValue(undefined);
    app = buildApp();
  });

  describe("refused: another practice's incident, on every id route", () => {
    for (const [name, send] of ID_ROUTES) {
      it(`${name} is answered like a missing id, and nothing else happens`, async () => {
        asAdminB();
        const other = await send(app, INCIDENT_A);
        expect(other.status).toBe(404);
        expect(other.body).toEqual(NOT_FOUND);
        expectLookupOnlyOf(INCIDENT_A);
        expectNothingBeyondLookup();

        vi.clearAllMocks();
        const missing = await send(app, MISSING);
        expect(missing.status).toBe(404);
        expect(missing.body).toEqual(other.body);
        expectNothingBeyondLookup();
      });
    }

    it('the same holds in the other direction', async () => {
      asAdminA();
      for (const [name, send] of ID_ROUTES) {
        const res = await send(app, INCIDENT_B);
        expect(res.status, name).toBe(404);
        expect(res.body, name).toEqual(NOT_FOUND);
      }
      expectNothingBeyondLookup();
    });

    it('an admin who belongs to no practice is refused on every id route', async () => {
      asNoPractice();
      for (const [name, send] of ID_ROUTES) {
        for (const id of [INCIDENT_A, INCIDENT_B]) expect((await send(app, id)).status, name).toBe(404);
      }
      expectNothingBeyondLookup();
    });

    it('a non-admin of the owning practice is refused before any lookup', async () => {
      asTherapistA();
      for (const [name, send] of ID_ROUTES) expect((await send(app, INCIDENT_A)).status, name).toBe(403);
      expect(mockStorage.getBreachIncident).not.toHaveBeenCalled();
      expectNothingBeyondLookup();
    });

    it('a malformed id is rejected before any lookup', async () => {
      asAdminA();
      for (const [name, send] of ID_ROUTES) {
        for (const id of MALFORMED_IDS) {
          expect((await send(app, id)).status, `${name} ${JSON.stringify(id)}`).toBe(400);
        }
      }
      expect(mockStorage.getBreachIncident).not.toHaveBeenCalled();
      expectNothingBeyondLookup();
    });
  });

  describe('the practice a request names does not change which practice an ordinary admin acts in', () => {
    it('GET /api/admin/breach-incidents lists the caller’s own practice, whatever ?practiceId says', async () => {
      asAdminA();
      const res = await request(app).get(`/api/admin/breach-incidents?practiceId=${PRACTICE_B}`);
      expect(res.status).toBe(200);
      expect(mockStorage.getBreachIncidentsByPractice).toHaveBeenCalledWith(PRACTICE_A);
      expect(res.body.map((i: any) => i.id)).toEqual([INCIDENT_A]);
    });

    it('POST /api/admin/breach-incidents files the record under the caller’s practice and creator', async () => {
      asAdminA();
      const res = await request(app).post('/api/admin/breach-incidents').send({
        practiceId: PRACTICE_B, createdBy: 'someone-else', id: 777,
        discoveredAt: '2026-01-02', description: 'synthetic', breachType: 'other',
      });
      expect(res.status).toBe(201);
      const [data] = mockStorage.createBreachIncident.mock.calls[0];
      expect(data).toMatchObject({ practiceId: PRACTICE_A, createdBy: 'admin-a', description: 'synthetic', breachType: 'other' });
      expect(data).not.toHaveProperty('id');
    });

    it('the compliance and management lists stay on the caller’s own practice', async () => {
      asAdminA();
      for (const url of [
        `/api/compliance/breach-incidents?practiceId=${PRACTICE_B}`,
        `/api/breach-management/incidents?practiceId=${PRACTICE_B}`,
        `/api/breach-management/dashboard?practiceId=${PRACTICE_B}`,
      ]) {
        mockStorage.getBreachIncidentsByPractice.mockClear();
        expect((await request(app).get(url)).status, url).toBe(200);
        expect(mockStorage.getBreachIncidentsByPractice, url).toHaveBeenCalledWith(PRACTICE_A);
        expect(mockStorage.getBreachIncidentsByPractice, url).not.toHaveBeenCalledWith(PRACTICE_B);
      }
    });

    it('an admin who belongs to no practice can neither list nor create', async () => {
      asNoPractice();
      const listed = await request(app).get(`/api/admin/breach-incidents?practiceId=${PRACTICE_A}`);
      const created = await request(app).post('/api/admin/breach-incidents').send({
        practiceId: PRACTICE_A, discoveredAt: '2026-01-02', description: 'synthetic', breachType: 'other',
      });
      for (const res of [listed, created]) {
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('NO_PRACTICE');
      }
      expect((await request(app).get('/api/compliance/breach-incidents')).status).toBe(400);
      expect((await request(app).get('/api/breach-management/incidents')).status).toBe(400);
      expectNothingBeyondLookup();
    });

    it('an update cannot move a record to another practice or forge its audit columns', async () => {
      asAdminA();
      for (const [name, send] of [
        ['PATCH /api/breach-management/incidents/:id', (id: number) => request(app).patch(`/api/breach-management/incidents/${id}`)],
        ['PATCH /api/admin/breach-incidents/:id', (id: number) => request(app).patch(`/api/admin/breach-incidents/${id}`)],
        ['PUT /api/compliance/breach-incidents/:id', (id: number) => request(app).put(`/api/compliance/breach-incidents/${id}`)],
      ] as Array<[string, (id: number) => request.Test]>) {
        mockStorage.updateBreachIncident.mockClear();
        const res = await send(INCIDENT_A).send({ status: 'investigating', practiceId: PRACTICE_B, id: INCIDENT_B, createdBy: 'x', createdAt: '2000-01-01' });
        expect(res.status, name).toBe(200);
        const [id, data] = mockStorage.updateBreachIncident.mock.calls[0];
        expect(id, name).toBe(INCIDENT_A);
        expect(data, name).toEqual({ status: 'investigating' });
      }
    });
  });

  describe("allowed: the caller's own practice", () => {
    for (const [name, send] of ID_ROUTES) {
      it(`${name} acts on the practice's own incident`, async () => {
        asAdminA();
        const res = await send(app, INCIDENT_A);
        expect(res.status).toBe(200);
        expectLookupOnlyOf(INCIDENT_A);
        for (const [, data] of mockStorage.updateBreachIncident.mock.calls) expect(data).not.toHaveProperty('practiceId');
      });
    }
  });

  describe('platform admin', () => {
    it("is refused another practice's incident on the record routes, like any other caller", async () => {
      asPlatform();
      expect((await request(app).get(`/api/breach-management/incidents/${INCIDENT_A}`)).status).toBe(404);
      expect((await request(app).get(`/api/admin/breach-incidents/${INCIDENT_A}`)).status).toBe(404);
      expect((await request(app).patch(`/api/admin/breach-incidents/${INCIDENT_A}`).send({ status: 'investigating' })).status).toBe(404);
      expect((await request(app).put(`/api/compliance/breach-incidents/${INCIDENT_A}`).send({ status: 'investigating' })).status).toBe(404);
    });

    it('lists and creates in their own practice, whatever practice the request names', async () => {
      asPlatform();
      for (const query of ['', `?practiceId=${PRACTICE_A}`]) {
        const listed = await request(app).get(`/api/admin/breach-incidents${query}`);
        expect(listed.status, query).toBe(200);
        expect(listed.body.map((i: any) => i.id), query).toEqual([INCIDENT_B]);
      }
      expect(mockStorage.getBreachIncidentsByPractice).not.toHaveBeenCalledWith(PRACTICE_A);

      for (const [url, body] of [
        [`/api/admin/breach-incidents?practiceId=${PRACTICE_A}`, { practiceId: PRACTICE_A }],
        ['/api/admin/breach-incidents', {}],
      ] as const) {
        mockStorage.createBreachIncident.mockClear();
        const created = await request(app).post(url).send({ ...body, discoveredAt: '2026-01-02', description: 'synthetic', breachType: 'other' });
        expect(created.status, url).toBe(201);
        expect(mockStorage.createBreachIncident.mock.calls[0][0], url).toMatchObject({ practiceId: PRACTICE_B, createdBy: 'platform' });
      }
    });

    it('a malformed practice id falls back to their own practice', async () => {
      asPlatform();
      const res = await request(app).get('/api/admin/breach-incidents?practiceId=abc');
      expect(res.status).toBe(200);
      expect(mockStorage.getBreachIncidentsByPractice).toHaveBeenCalledWith(PRACTICE_B);
    });
  });
});
