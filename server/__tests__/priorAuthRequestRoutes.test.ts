/**
 * /api/prior-auth-requests (routes/prior-auth-requests.ts): every call acts in
 * the caller's own practice, ids are validated, service refusals become the
 * right status, and the path is covered by the MFA gate.
 *
 * The service is mocked. Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const OWN = 22;
const OTHER = 11;

const { mockService, authCtx, PriorAuthError } = vi.hoisted(() => {
  class PriorAuthError extends Error {
    constructor(readonly status: number, message: string, readonly details?: unknown) {
      super(message);
    }
  }
  const names = [
    'buildFormInput', 'createRequest', 'createRequirement', 'deleteRequirement', 'getFollowUpQueue', 'getRequest', 'listRequests',
    'listRequirements', 'markSubmitted', 'recordDecision', 'recordFollowUp', 'runCheck', 'updateRequest', 'updateRequirement',
  ] as const;
  const mockService = Object.fromEntries(names.map((n) => [n, vi.fn()])) as Record<(typeof names)[number], ReturnType<typeof vi.fn>>;
  return { mockService, authCtx: { practiceId: 22 as number | null }, PriorAuthError };
});

vi.mock('../services/priorAuthRequestService', () => ({ ...mockService, PriorAuthError }));
vi.mock('../services/priorAuthFormRenderer', () => ({ renderPriorAuthForm: vi.fn(async () => Buffer.from('%PDF-synthetic')) }));
vi.mock('../db', () => ({ db: {}, getDb: async () => ({}) }));
vi.mock('../storage', () => ({ storage: {} }));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'u1' } };
    req.userPracticeId = authCtx.practiceId;
    next();
  },
}));

import router from '../routes/prior-auth-requests';
import { requiresMfaEnforcement } from '../middleware/mfa-required';

const BASE = '/api/prior-auth-requests';
let app: Express;

beforeEach(() => {
  for (const fn of Object.values(mockService)) fn.mockReset();
  authCtx.practiceId = OWN;
  app = express();
  app.use(express.json());
  app.use(BASE, router);
});

describe('practice scoping', () => {
  it('uses the caller’s own practice for every call, whatever the request names', async () => {
    mockService.listRequests.mockResolvedValue([]);
    mockService.createRequest.mockResolvedValue({ id: 1 });
    mockService.getRequest.mockResolvedValue({ request: { id: 1 }, events: [] });
    mockService.markSubmitted.mockResolvedValue({ id: 1 });
    mockService.listRequirements.mockResolvedValue([]);

    await request(app).get(`${BASE}?practiceId=${OTHER}&patientId=5`).expect(200);
    await request(app).post(`${BASE}?practiceId=${OTHER}`).send({ practiceId: OTHER, patientId: 5 }).expect(201);
    await request(app).get(`${BASE}/1?practiceId=${OTHER}`).expect(200);
    await request(app).post(`${BASE}/1/submit`).send({ practiceId: OTHER }).expect(200);
    await request(app).get(`${BASE}/requirements?practiceId=${OTHER}`).expect(200);

    expect(mockService.listRequests).toHaveBeenCalledWith(OWN, { patientId: 5, status: undefined });
    expect(mockService.createRequest.mock.calls[0].slice(0, 2)).toEqual([OWN, 'u1']);
    expect(mockService.getRequest).toHaveBeenCalledWith(1, OWN);
    expect(mockService.markSubmitted.mock.calls[0].slice(0, 3)).toEqual([1, OWN, 'u1']);
    expect(mockService.listRequirements).toHaveBeenCalledWith(OWN);
  });

  it('an account with no practice is refused before the service is reached', async () => {
    authCtx.practiceId = null;
    for (const [method, path] of [['get', BASE], ['get', `${BASE}/queue`], ['get', `${BASE}/1`], ['post', `${BASE}/1/decision`], ['get', `${BASE}/requirements`]] as const) {
      const res = await (request(app) as any)[method](path).send({});
      expect(res.status, path).toBe(403);
      expect(res.body.code).toBe('NO_PRACTICE');
    }
    for (const fn of Object.values(mockService)) expect(fn).not.toHaveBeenCalled();
  });
});

describe('input and errors', () => {
  it('rejects ids that are not whole positive numbers', async () => {
    for (const id of ['0', 'abc', '1.5', '-3', '1 OR 1=1']) {
      expect((await request(app).get(`${BASE}/${encodeURIComponent(id)}`)).status, id).toBe(400);
      expect((await request(app).post(`${BASE}/${encodeURIComponent(id)}/submit`).send({})).status, id).toBe(400);
    }
    expect((await request(app).get(`${BASE}?patientId=abc`)).status).toBe(400);
    expect((await request(app).get(`${BASE}?status=everything`)).status).toBe(400);
    expect(mockService.getRequest).not.toHaveBeenCalled();
    expect(mockService.listRequests).not.toHaveBeenCalled();
  });

  it('a refusal from the service keeps its status, message and details', async () => {
    mockService.markSubmitted.mockRejectedValue(new PriorAuthError(409, 'This request is not ready to send.', { findings: [{ code: 'document_missing' }] }));
    const res = await request(app).post(`${BASE}/1/submit`).send({});
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ message: 'This request is not ready to send.', details: { findings: [{ code: 'document_missing' }] } });

    mockService.getRequest.mockRejectedValue(new PriorAuthError(404, 'Request not found'));
    expect((await request(app).get(`${BASE}/2`)).body).toEqual({ message: 'Request not found' });
  });

  it('an unexpected failure answers 500 without the underlying message', async () => {
    mockService.getFollowUpQueue.mockRejectedValue(new Error('relation "prior_auth_requests" does not exist'));
    const res = await request(app).get(`${BASE}/queue`);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('relation');
  });

  it('queue is not read as an id, and dueOnly is passed through', async () => {
    mockService.getFollowUpQueue.mockResolvedValue([]);
    await request(app).get(`${BASE}/queue?dueOnly=true`).expect(200);
    expect(mockService.getFollowUpQueue).toHaveBeenCalledWith(OWN, { dueOnly: true });
    expect(mockService.getRequest).not.toHaveBeenCalled();
  });
});

describe('request form', () => {
  it('downloads as a PDF that is not cached', async () => {
    mockService.buildFormInput.mockResolvedValue({});
    const res = await request(app).get(`${BASE}/7/form.pdf`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe('attachment; filename="prior-auth-request-7.pdf"');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(mockService.buildFormInput).toHaveBeenCalledWith(7, OWN);
  });
});

describe('MFA gate', () => {
  it('covers the prior authorization request paths and nothing with a longer name', () => {
    for (const path of [BASE, `${BASE}/`, `${BASE}/queue`, `${BASE}/7/form.pdf`, `${BASE}/requirements`, `${BASE}?patientId=5`]) {
      expect(requiresMfaEnforcement(path, 'billing'), path).toBe(true);
    }
    expect(requiresMfaEnforcement('/api/prior-auth-requests-summary', 'billing')).toBe(false);
  });
});
