/**
 * Ids and identity fields named in a request body:
 *
 *   time tracking     start, manual and PATCH: patientId / appointmentId must
 *                     belong to the caller's practice. Another practice's id
 *                     answers exactly like a missing one (404, same body) and
 *                     no entry is written.
 *   settings upserts  booking and telehealth settings and insurance rates
 *                     never take `id` from the body.
 *
 * Storage and services are mocked. Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const OWN = 22;
const OTHER = 11;

const { mockStorage, mockTime } = vi.hoisted(() => {
  const mockStorage: Record<string, any> = new Proxy({}, { get(t: any, p: string) { return (t[p] ??= vi.fn()); } });
  return {
    mockStorage,
    mockTime: { startTimer: vi.fn(), createManualEntry: vi.fn(), updateTimeEntry: vi.fn() },
  };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: {}, dbReady: Promise.resolve(), getDb: async () => ({}) }));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../services/timeTrackingService', () => mockTime);
vi.mock('../middleware/rate-limiter', () => ({ telehealthJoinLimiter: (_r: any, _s: any, n: any) => n(), telehealthTokenLimiter: (_r: any, _s: any, n: any) => n() }));
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'user-77' } };
    req.userPracticeId = OWN;
    req.authorizedPracticeId = OWN;
    req.userRole = 'admin';
    next();
  },
}));

import timeRouter from '../routes/time-tracking';
import bookingRouter from '../routes/booking';
import telehealthRouter from '../routes/telehealth';

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/time-tracking', timeRouter);
  a.use('/api', bookingRouter);
  a.use('/api', telehealthRouter);
  return a;
}

const OWN_PATIENT = { id: 50, practiceId: OWN };
const FOREIGN_PATIENT = { id: 80, practiceId: OTHER };
const OWN_APPT = { id: 60, practiceId: OWN };
const FOREIGN_APPT = { id: 90, practiceId: OTHER };

beforeEach(() => {
  vi.clearAllMocks();
  mockStorage.getUser.mockResolvedValue({ id: 'user-77', role: 'admin', practiceId: OWN });
  mockStorage.getPatient.mockImplementation(async (id: number) => ({ 50: OWN_PATIENT, 80: FOREIGN_PATIENT } as any)[id]);
  mockStorage.getAppointment.mockImplementation(async (id: number) => ({ 60: OWN_APPT, 90: FOREIGN_APPT } as any)[id]);
  mockTime.startTimer.mockResolvedValue({ id: 1 });
  mockTime.createManualEntry.mockResolvedValue({ id: 1 });
  mockTime.updateTimeEntry.mockResolvedValue({ id: 1 });
  mockStorage.upsertBookingSettings.mockImplementation(async (d: any) => d);
  mockStorage.upsertTelehealthSettings.mockImplementation(async (d: any) => d);
});

const manual = { activityType: 'documentation', startTime: '2026-01-05T10:00:00Z', endTime: '2026-01-05T11:00:00Z' };

describe('time tracking: patient and appointment must be the caller\'s own', () => {
  const routes: Array<[string, string, string, any, () => any]> = [
    ['start', 'post', '/api/time-tracking/start', { activityType: 'documentation' }, () => mockTime.startTimer],
    ['manual', 'post', '/api/time-tracking/manual', manual, () => mockTime.createManualEntry],
    ['patch', 'patch', '/api/time-tracking/5', { notes: 'x' }, () => mockTime.updateTimeEntry],
  ];

  for (const [name, method, path, base, writer] of routes) {
    it(`${name}: own patient and appointment are accepted`, async () => {
      const res = await (request(app()) as any)[method](path).send({ ...base, patientId: 50, appointmentId: 60 });
      expect(res.status).toBeLessThan(300);
      expect(writer()).toHaveBeenCalled();
    });

    it(`${name}: a foreign patient answers like a missing one and writes nothing`, async () => {
      const foreign = await (request(app()) as any)[method](path).send({ ...base, patientId: 80 });
      const missing = await (request(app()) as any)[method](path).send({ ...base, patientId: 12345 });
      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      expect(writer()).not.toHaveBeenCalled();
    });

    it(`${name}: a foreign appointment answers like a missing one and writes nothing`, async () => {
      const foreign = await (request(app()) as any)[method](path).send({ ...base, appointmentId: 90 });
      const missing = await (request(app()) as any)[method](path).send({ ...base, appointmentId: 12345 });
      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      expect(writer()).not.toHaveBeenCalled();
    });
  }

  it('entries with no patient or appointment still work', async () => {
    const res = await request(app()).post('/api/time-tracking/start').send({ activityType: 'admin' });
    expect(res.status).toBe(201);
  });
});

describe('settings upserts never take id from the body', () => {
  it('booking settings', async () => {
    const res = await request(app()).post('/api/booking/settings').send({ welcomeMessage: 'hi', id: 999, practiceId: OTHER });
    expect(res.status).toBe(200);
    const written = mockStorage.upsertBookingSettings.mock.calls[0][0];
    expect(written).toMatchObject({ welcomeMessage: 'hi', practiceId: OWN });
    expect(written).not.toHaveProperty('id');
  });

  it('telehealth settings', async () => {
    const res = await request(app()).post('/api/telehealth/settings').send({ isEnabled: true, id: 999, practiceId: OTHER });
    expect(res.status).toBe(200);
    const written = mockStorage.upsertTelehealthSettings.mock.calls[0][0];
    expect(written).toMatchObject({ isEnabled: true, practiceId: OWN });
    expect(written).not.toHaveProperty('id');
  });
});
