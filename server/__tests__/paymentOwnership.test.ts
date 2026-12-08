/**
 * Payment settings and payment methods stay inside the caller's practice.
 *
 *   PUT    /api/payment-settings            the practice is the caller's, never the body's
 *   PATCH  /api/payment-methods/:id         another practice's method reads like a missing one
 *   POST   /api/payment-methods/:id/set-default
 *   DELETE /api/payment-methods/:id
 *
 * Storage is mocked. Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const OWN = 22;
const OTHER = 11;

const { mockStorage } = vi.hoisted(() => {
  const mockStorage: Record<string, any> = new Proxy({}, { get(t: any, p: string) { return (t[p] ??= vi.fn()); } });
  return { mockStorage };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../services/accountingLedger', () => ({ buildLedger: vi.fn(), periodBounds: vi.fn() }));
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'user-77' } };
    req.userPracticeId = OWN;
    req.userRole = 'billing';
    next();
  },
}));

import paymentsRouter from '../routes/payments';

let app: Express;
beforeEach(() => {
  for (const k of Object.keys(mockStorage)) delete (mockStorage as any)[k];
  mockStorage.getUser.mockResolvedValue({ id: 'user-77', role: 'billing', practiceId: OWN });
  mockStorage.upsertPracticePaymentSettings.mockImplementation(async (d: any) => ({ id: 1, ...d }));
  const methods: Record<number, any> = {
    5: { id: 5, practiceId: OWN, patientId: 50, type: 'card' },
    80: { id: 80, practiceId: OTHER, patientId: 800, type: 'card' },
  };
  mockStorage.getPatientPaymentMethod.mockImplementation(async (id: number) => methods[id]);
  mockStorage.updatePatientPaymentMethod.mockImplementation(async (id: number, d: any) => ({ ...methods[id], ...d }));
  mockStorage.setDefaultPaymentMethod.mockImplementation(async (id: number) => ({ ...methods[id], isDefault: true }));
  mockStorage.deletePatientPaymentMethod.mockResolvedValue(undefined);
  app = express();
  app.use(express.json());
  app.use('/api', paymentsRouter);
});

describe('PUT /api/payment-settings', () => {
  it('writes the caller\'s practice whatever the body names', async () => {
    const res = await request(app).put('/api/payment-settings').send({ practiceId: OTHER, acceptCards: false });

    expect(res.status).toBe(200);
    expect(mockStorage.upsertPracticePaymentSettings).toHaveBeenCalledTimes(1);
    const saved = mockStorage.upsertPracticePaymentSettings.mock.calls[0][0];
    expect(saved.practiceId).toBe(OWN);
    expect(saved.acceptCards).toBe(false);
  });

  it('a string practice id, a missing one and a row id in the body all end up as the caller\'s practice and no forced id', async () => {
    for (const body of [{ practiceId: String(OTHER) }, {}, { id: 999, practiceId: OTHER }]) {
      mockStorage.upsertPracticePaymentSettings.mockClear();
      expect((await request(app).put('/api/payment-settings').send({ acceptCash: true, ...body })).status).toBe(200);
      const saved = mockStorage.upsertPracticePaymentSettings.mock.calls[0][0];
      expect(saved.practiceId).toBe(OWN);
      expect(saved.id).toBeUndefined();
    }
  });

  it('still refuses a role that is not admin or billing', async () => {
    mockStorage.getUser.mockResolvedValue({ id: 'user-77', role: 'therapist', practiceId: OWN });
    expect((await request(app).put('/api/payment-settings').send({ acceptCards: true })).status).toBe(403);
    expect(mockStorage.upsertPracticePaymentSettings).not.toHaveBeenCalled();
  });
});

describe('payment methods', () => {
  it('own method: PATCH, set-default and DELETE work', async () => {
    expect((await request(app).patch('/api/payment-methods/5').send({ nickname: 'synthetic' })).status).toBe(200);
    expect(mockStorage.updatePatientPaymentMethod).toHaveBeenCalledWith(5, { nickname: 'synthetic' });
    expect((await request(app).post('/api/payment-methods/5/set-default').send({})).status).toBe(200);
    expect(mockStorage.setDefaultPaymentMethod).toHaveBeenCalledWith(5, 50);
    expect((await request(app).delete('/api/payment-methods/5')).status).toBe(200);
    expect(mockStorage.deletePatientPaymentMethod).toHaveBeenCalledWith(5);
  });

  it.each([
    ['PATCH', (a: Express, id: number) => request(a).patch(`/api/payment-methods/${id}`).send({ isActive: false }), 'updatePatientPaymentMethod'],
    ['POST set-default', (a: Express, id: number) => request(a).post(`/api/payment-methods/${id}/set-default`).send({}), 'setDefaultPaymentMethod'],
    ['DELETE', (a: Express, id: number) => request(a).delete(`/api/payment-methods/${id}`), 'deletePatientPaymentMethod'],
  ])("%s: another practice's method reads exactly like a missing one and nothing changes", async (_n, call, writer) => {
    const theirs = await call(app, 80);
    const missing = await call(app, 9999);

    expect(theirs.status).toBe(404);
    expect(theirs.body).toEqual({ message: 'Payment method not found' });
    expect(missing.status).toBe(theirs.status);
    expect(missing.body).toEqual(theirs.body);
    expect(mockStorage[writer]).not.toHaveBeenCalled();
  });

  it('a non-numeric id is a 400 and nothing is looked up or changed', async () => {
    const res = await request(app).delete('/api/payment-methods/abc');
    expect(res.status).toBe(400);
    expect(mockStorage.getPatientPaymentMethod).not.toHaveBeenCalled();
    expect(mockStorage.deletePatientPaymentMethod).not.toHaveBeenCalled();
  });
});
