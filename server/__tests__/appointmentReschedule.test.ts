/**
 * Rescheduling an appointment from the calendar: one route that moves the
 * time, keeps the length, and leaves every other field alone.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const { mockStorage, authCtx } = vi.hoisted(() => ({
  mockStorage: {
    getAppointment: vi.fn(),
    updateAppointment: vi.fn(),
    getAppointmentsBySeriesId: vi.fn(),
    getAppointmentsByDateRange: vi.fn(),
    deleteSeriesBySeriesId: vi.fn(),
    updateSeriesBySeriesId: vi.fn(),
    cancelSeriesBySeriesId: vi.fn(),
    getPatient: vi.fn(),
    getPractice: vi.fn(),
    getAppointmentType: vi.fn(),
    createAuditLog: vi.fn(async () => ({})),
  },
  authCtx: { role: 'admin', practiceId: 2 as number | null, platformAdmin: false },
}));

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({
  db: {
    execute: vi.fn(async () => ({ rows: [] })),
    select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([])) })) })),
  },
}));
vi.mock('../replitAuth', () => ({
  setupAuth: vi.fn(),
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'u1' } };
    req.userPracticeId = authCtx.practiceId;
    req.userRole = authCtx.role;
    req.isPlatformAdmin = authCtx.platformAdmin;
    next();
  },
}));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../services/stripeService', () => ({
  chargeCopay: vi.fn(), isStripeConfigured: () => true,
  createPatientPaymentLink: vi.fn(), practiceMayCollectPatientPayments: () => true,
}));

import appointmentsRouter from '../routes/appointments';

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api/appointments', appointmentsRouter);
  return app;
}


const START = '2026-12-16T14:00:00.000Z';
const END = '2026-12-16T14:45:00.000Z';
const NEW_START = '2026-12-18T16:30:00.000Z';
const appt = (over: Record<string, unknown> = {}) => ({
  id: 7, practiceId: 2, patientId: 5, therapistId: 't1', startTime: START, endTime: END,
  status: 'scheduled', checkedInAt: null, checkedOutAt: null, sessionStartedAt: null, ...over,
});
const move = (body: unknown, id = 7) => request(buildApp()).post(`/api/appointments/${id}/reschedule`).send(body as object);

beforeEach(() => {
  vi.clearAllMocks();
  authCtx.role = 'therapist';
  authCtx.practiceId = 2;
  authCtx.platformAdmin = false;
  mockStorage.getAppointment.mockResolvedValue(appt());
  mockStorage.getAppointmentsByDateRange.mockResolvedValue([]);
  mockStorage.updateAppointment.mockImplementation(async (_id: number, data: any) => ({ ...appt(), ...data }));
});

describe('POST /api/appointments/:id/reschedule', () => {
  it('moves the appointment, keeps its length and clears the sent reminder', async () => {
    const res = await move({ startTime: NEW_START });
    expect(res.status).toBe(200);
    expect(mockStorage.updateAppointment).toHaveBeenCalledTimes(1);
    const [id, data] = mockStorage.updateAppointment.mock.calls[0];
    expect(id).toBe(7);
    expect(Object.keys(data).sort()).toEqual(['endTime', 'reminderSent', 'reminderSentAt', 'startTime']);
    expect(data.startTime.toISOString()).toBe(NEW_START);
    expect(data.endTime.toISOString()).toBe('2026-12-18T17:15:00.000Z');
    expect(data.reminderSent).toBe(false);
    expect(data.reminderSentAt).toBeNull();
  });

  it('writes nothing but the time, whatever else the request carries', async () => {
    await move({ startTime: NEW_START, practiceId: 99, patientId: 1, status: 'completed', endTime: '2030-01-01T00:00:00.000Z' });
    const [, data] = mockStorage.updateAppointment.mock.calls[0];
    expect(Object.keys(data).sort()).toEqual(['endTime', 'reminderSent', 'reminderSentAt', 'startTime']);
    expect(data.endTime.toISOString()).toBe('2026-12-18T17:15:00.000Z');
  });

  it("answers 404 for another practice's appointment and changes nothing", async () => {
    mockStorage.getAppointment.mockResolvedValue(appt({ practiceId: 99 }));
    const res = await move({ startTime: NEW_START });
    expect(res.status).toBe(404);
    expect(mockStorage.updateAppointment).not.toHaveBeenCalled();
  });

  it.each([
    ['cancelled', { status: 'cancelled' }],
    ['checked in', { checkedInAt: START }],
    ['in session', { sessionStartedAt: START }],
    ['checked out', { checkedOutAt: START }],
    ['completed', { status: 'completed' }],
  ])('refuses an appointment that is %s', async (_label, over) => {
    mockStorage.getAppointment.mockResolvedValue(appt(over));
    const res = await move({ startTime: NEW_START });
    expect(res.status).toBe(400);
    expect(mockStorage.updateAppointment).not.toHaveBeenCalled();
  });

  it.each([[{}], [{ startTime: 'next tuesday' }], [{ startTime: 1766000000000 }], [{ startTime: START }]])(
    'refuses a missing, unreadable or unchanged time: %j', async (body) => {
      const res = await move(body);
      expect(res.status).toBe(400);
      expect(mockStorage.updateAppointment).not.toHaveBeenCalled();
    });

  it("asks before double-booking the therapist, and books once confirmed", async () => {
    mockStorage.getAppointmentsByDateRange.mockResolvedValue([
      appt({ id: 8, startTime: '2026-12-18T16:00:00.000Z', endTime: '2026-12-18T16:45:00.000Z' }),
    ]);
    const asked = await move({ startTime: NEW_START });
    expect(asked.status).toBe(409);
    expect(asked.body.code).toBe('appointment_overlap');
    expect(mockStorage.updateAppointment).not.toHaveBeenCalled();
    const confirmed = await move({ startTime: NEW_START, confirmOverlap: true });
    expect(confirmed.status).toBe(200);
    expect(mockStorage.updateAppointment).toHaveBeenCalledTimes(1);
  });

  it('does not count itself, cancelled visits, other therapists or back-to-back visits as a clash', async () => {
    mockStorage.getAppointmentsByDateRange.mockResolvedValue([
      appt({ id: 7, startTime: NEW_START, endTime: '2026-12-18T17:15:00.000Z' }),
      appt({ id: 8, status: 'cancelled', startTime: NEW_START, endTime: '2026-12-18T17:15:00.000Z' }),
      appt({ id: 9, therapistId: 't2', startTime: NEW_START, endTime: '2026-12-18T17:15:00.000Z' }),
      appt({ id: 10, startTime: '2026-12-18T15:45:00.000Z', endTime: NEW_START }),
      appt({ id: 11, startTime: '2026-12-18T17:15:00.000Z', endTime: '2026-12-18T18:00:00.000Z' }),
    ]);
    const res = await move({ startTime: NEW_START });
    expect(res.status).toBe(200);
  });
});
