/**
 * Scheduling records addressed by id are acted on only inside the caller's
 * own practice (routes/booking.ts, routes/telehealth.ts, routes/sessions.ts):
 *
 *   PATCH/DELETE /api/booking/appointment-types/:id
 *   DELETE       /api/booking/availability/:id
 *   DELETE       /api/booking/time-off/:id
 *   POST         /api/booking/bookings/:id/confirm
 *   POST         /api/booking/bookings/:id/cancel
 *   POST         /api/telehealth/sessions      (the appointment it is for)
 *   POST         /api/superbills               (the patient and session it names)
 *
 * A record of another practice gets the same answer as one that does not
 * exist, and nothing is read for it, written for it or returned about it.
 * A practice named in the request changes nothing, for any caller.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import { PgDialect } from 'drizzle-orm/pg-core';

const OWN = 22;
const OTHER = 11;
const ROLES = ['therapist', 'billing', 'admin'] as const;

const { mockStorage, authCtx, tables, fakeDb } = vi.hoisted(() => {
  const tables: Record<string, Array<{ id: number; practiceId: number }>> = {
    therapist_availability: [],
    therapist_time_off: [],
  };
  const deletes: Array<{ table: string; sql: string; params: unknown[] }> = [];
  const fakeDb = {
    deletes,
    render: null as null | ((cond: unknown) => { sql: string; params: unknown[] }),
    delete(table: any) {
      const name: string = table[Symbol.for('drizzle:Name')];
      return {
        where: (cond: unknown) => ({
          returning: async () => {
            const { sql, params } = fakeDb.render!(cond);
            deletes.push({ table: name, sql, params });
            // The statement under test is `id = $1 AND practice_id = $2`.
            const scoped = sql.includes('"practice_id"');
            const [id, practiceId] = params as number[];
            const gone = tables[name].filter((r) => r.id === id && (!scoped || r.practiceId === practiceId));
            tables[name] = tables[name].filter((r) => !gone.includes(r));
            return gone.map((r) => ({ id: r.id }));
          },
        }),
      };
    },
  };
  return {
    tables,
    fakeDb,
    authCtx: { role: 'therapist', practiceId: 22 as number | null, isPlatformAdmin: false },
    mockStorage: {
      getUser: vi.fn(),
      getAppointmentType: vi.fn(),
      updateAppointmentType: vi.fn(),
      deleteAppointmentType: vi.fn(),
      deleteTherapistAvailability: vi.fn(),
      deleteTherapistTimeOff: vi.fn(),
      getOnlineBooking: vi.fn(),
      createAppointment: vi.fn(),
      confirmOnlineBooking: vi.fn(),
      cancelOnlineBooking: vi.fn(),
      getAppointment: vi.fn(),
      getTelehealthSessionByAppointment: vi.fn(),
      generateTelehealthRoomName: vi.fn(() => 'room-synthetic'),
      generatePatientAccessCode: vi.fn(() => 'CODE-SYN'),
      createTelehealthSession: vi.fn(),
      getPatient: vi.fn(),
      getTreatmentSession: vi.fn(),
      getCptCodes: vi.fn(),
      getIcd10Codes: vi.fn(),
      resolvePracticeCptRate: vi.fn(),
      createClaim: vi.fn(),
      createClaimLineItem: vi.fn(),
    },
  };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: fakeDb, getDb: async () => fakeDb }));
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../services/cacheService', () => ({
  cache: { wrap: vi.fn(async (_k: string, _t: number, fn: () => unknown) => fn()), del: vi.fn(), delPattern: vi.fn() },
  CacheKeys: new Proxy({}, { get: () => () => 'key' }),
  CacheTTL: new Proxy({}, { get: () => 60 }),
}));
vi.mock('../middleware/rate-limiter', () => ({
  telehealthJoinLimiter: (_req: any, _res: any, next: any) => next(),
  telehealthTokenLimiter: (_req: any, _res: any, next: any) => next(),
}));
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'u1' } };
    req.userPracticeId = authCtx.practiceId;
    req.userRole = authCtx.role;
    req.isPlatformAdmin = authCtx.isPlatformAdmin;
    next();
  },
}));

import bookingRouter from '../routes/booking';
import telehealthRouter from '../routes/telehealth';
import sessionsRouter from '../routes/sessions';

fakeDb.render = (cond) => new PgDialect().sqlToQuery(cond as any);

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api', bookingRouter);
  app.use('/api', telehealthRouter);
  app.use('/api', sessionsRouter);
  return app;
}

function signInAs(role: string, opts: { practiceId?: number | null; platform?: boolean } = {}) {
  authCtx.role = role;
  authCtx.practiceId = opts.practiceId === undefined ? OWN : opts.practiceId;
  authCtx.isPlatformAdmin = !!opts.platform;
  mockStorage.getUser.mockResolvedValue({ id: 'u1', role, practiceId: authCtx.practiceId });
}

const NO_PRACTICE = { message: 'Your account is not assigned to a practice.', code: 'NO_PRACTICE' };

let app: Express;
beforeEach(() => {
  vi.clearAllMocks();
  signInAs('admin');
  tables.therapist_availability = [{ id: 1, practiceId: OWN }, { id: 2, practiceId: OTHER }];
  tables.therapist_time_off = [{ id: 1, practiceId: OWN }, { id: 2, practiceId: OTHER }];
  fakeDb.deletes.length = 0;
  app = buildApp();
});

// ---------------------------------------------------------------- appointment types

describe('appointment types by id', () => {
  beforeEach(() => {
    mockStorage.getAppointmentType.mockImplementation(async (id: number) =>
      id === 5 ? { id: 5, practiceId: OWN, name: 'Own' } : id === 6 ? { id: 6, practiceId: OTHER, name: 'Theirs' } : undefined);
    mockStorage.updateAppointmentType.mockImplementation(async (id: number, body: any) => ({ id, practiceId: OWN, ...body }));
  });

  it.each(['billing', 'admin'])('%s changes and deletes a type of their own practice', async (role) => {
    signInAs(role);
    const patch = await request(app).patch('/api/booking/appointment-types/5').send({ name: 'Renamed' });
    expect(patch.status).toBe(200);
    expect(mockStorage.updateAppointmentType).toHaveBeenCalledWith(5, { name: 'Renamed' });

    const del = await request(app).delete('/api/booking/appointment-types/5');
    expect(del.status).toBe(200);
    expect(mockStorage.deleteAppointmentType).toHaveBeenCalledWith(5);
  });

  it.each(['billing', 'admin'])("%s gets the same 404 for another practice's type as for a missing or malformed id", async (role) => {
    signInAs(role);
    for (const id of ['6', '999', 'abc', '6%20OR%201=1']) {
      const patch = await request(app).patch(`/api/booking/appointment-types/${id}`).send({ name: 'x' });
      const del = await request(app).delete(`/api/booking/appointment-types/${id}`);
      expect(patch.status, `PATCH ${id}`).toBe(404);
      expect(patch.body).toEqual({ message: 'Appointment type not found' });
      expect(del.status, `DELETE ${id}`).toBe(404);
      expect(del.body).toEqual({ message: 'Appointment type not found' });
    }
    expect(mockStorage.updateAppointmentType).not.toHaveBeenCalled();
    expect(mockStorage.deleteAppointmentType).not.toHaveBeenCalled();
  });

  it('a practice named in the request does not widen anyone, a platform admin included', async () => {
    signInAs('admin', { platform: true });
    const patch = await request(app).patch(`/api/booking/appointment-types/6?practiceId=${OTHER}`).send({ name: 'x', practiceId: OTHER });
    const del = await request(app).delete(`/api/booking/appointment-types/6?practiceId=${OTHER}`);
    expect(patch.status).toBe(404);
    expect(del.status).toBe(404);
    expect(mockStorage.updateAppointmentType).not.toHaveBeenCalled();
    expect(mockStorage.deleteAppointmentType).not.toHaveBeenCalled();
  });

  it('a therapist is still refused by role, and an account with no practice by scope', async () => {
    signInAs('therapist');
    expect((await request(app).patch('/api/booking/appointment-types/5').send({})).status).toBe(403);

    signInAs('admin', { practiceId: null, platform: true });
    const res = await request(app).delete('/api/booking/appointment-types/5');
    expect(res.status).toBe(403);
    expect(res.body).toEqual(NO_PRACTICE);
    expect(mockStorage.deleteAppointmentType).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- availability and time off

describe.each([
  { what: 'availability', path: '/api/booking/availability', table: 'therapist_availability', gone: 'Availability deleted', missing: 'Availability not found' },
  { what: 'time off', path: '/api/booking/time-off', table: 'therapist_time_off', gone: 'Time off deleted', missing: 'Time off not found' },
])('deleting $what by id', ({ path, table, gone, missing }) => {
  it.each(ROLES)("%s deletes a row of their own practice, in one statement bound to that practice", async (role) => {
    signInAs(role);
    const res = await request(app).delete(`${path}/1`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ message: gone });
    expect(tables[table]).toEqual([{ id: 2, practiceId: OTHER }]);
    expect(fakeDb.deletes).toHaveLength(1);
    expect(fakeDb.deletes[0].table).toBe(table);
    expect(fakeDb.deletes[0].sql).toContain('"practice_id"');
    expect(fakeDb.deletes[0].params).toEqual([1, OWN]);
  });

  it.each(ROLES)("%s gets the same 404 for another practice's row as for a missing or malformed id, and the row stays", async (role) => {
    signInAs(role);
    for (const id of ['2', '999', 'abc']) {
      const res = await request(app).delete(`${path}/${id}`);
      expect(res.status, id).toBe(404);
      expect(res.body).toEqual({ message: missing });
    }
    expect(tables[table]).toEqual([{ id: 1, practiceId: OWN }, { id: 2, practiceId: OTHER }]);
    expect(mockStorage.deleteTherapistAvailability).not.toHaveBeenCalled();
    expect(mockStorage.deleteTherapistTimeOff).not.toHaveBeenCalled();
  });

  it('a practice named in the request does not widen anyone, a platform admin included', async () => {
    signInAs('admin', { platform: true });
    const res = await request(app).delete(`${path}/2?practiceId=${OTHER}`).send({ practiceId: OTHER });
    expect(res.status).toBe(404);
    expect(tables[table]).toHaveLength(2);
    expect(fakeDb.deletes[0].params).toEqual([2, OWN]);
  });

  it('an account with no practice is refused before any statement runs', async () => {
    signInAs('admin', { practiceId: null, platform: true });
    const res = await request(app).delete(`${path}/1`);
    expect(res.status).toBe(403);
    expect(res.body).toEqual(NO_PRACTICE);
    expect(fakeDb.deletes).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- online bookings

describe('confirming and cancelling an online booking', () => {
  const own = { id: 7, practiceId: OWN, patientId: 70, therapistId: 't-own', appointmentTypeId: null, requestedDate: '2026-12-10', requestedTime: '10:00', notes: null, guestEmail: 'own@synthetic.test' };
  const theirs = { id: 8, practiceId: OTHER, patientId: 80, therapistId: 't-other', appointmentTypeId: null, requestedDate: '2026-12-10', requestedTime: '10:00', notes: 'private', guestEmail: 'theirs@synthetic.test' };

  beforeEach(() => {
    mockStorage.getOnlineBooking.mockImplementation(async (id: number) => (id === 7 ? own : id === 8 ? theirs : undefined));
    mockStorage.createAppointment.mockImplementation(async (a: any) => ({ id: 900, ...a }));
    mockStorage.confirmOnlineBooking.mockImplementation(async (id: number, appointmentId: number) => ({ ...own, id, appointmentId, status: 'confirmed' }));
    mockStorage.cancelOnlineBooking.mockImplementation(async (id: number, reason?: string) => ({ ...own, id, status: 'cancelled', cancellationReason: reason }));
  });

  it('a booking that is no longer pending is not confirmed again, and no second appointment is made', async () => {
    for (const status of ['confirmed', 'cancelled', 'completed']) {
      mockStorage.getOnlineBooking.mockImplementation(async (id: number) => (id === 7 ? { ...own, status, appointmentId: 900 } : undefined));
      const res = await request(app).post('/api/booking/bookings/7/confirm').send({});
      expect(res.status, status).toBe(409);
      expect(res.body, status).toEqual({ message: `This booking is already ${status}.` });
    }
    expect(mockStorage.createAppointment).not.toHaveBeenCalled();
    expect(mockStorage.confirmOnlineBooking).not.toHaveBeenCalled();

    mockStorage.getOnlineBooking.mockImplementation(async (id: number) => (id === 7 ? { ...own, status: 'pending' } : undefined));
    expect((await request(app).post('/api/booking/bookings/7/confirm').send({})).status).toBe(200);
    expect(mockStorage.createAppointment).toHaveBeenCalledTimes(1);
  });

  it.each(ROLES)('%s confirms and cancels a booking of their own practice', async (role) => {
    signInAs(role);
    const confirm = await request(app).post('/api/booking/bookings/7/confirm').send({});
    expect(confirm.status).toBe(200);
    expect(mockStorage.createAppointment).toHaveBeenCalledWith(expect.objectContaining({ practiceId: OWN, patientId: 70 }));
    expect(mockStorage.confirmOnlineBooking).toHaveBeenCalledWith(7, 900);

    const cancel = await request(app).post('/api/booking/bookings/7/cancel').send({ reason: 'synthetic' });
    expect(cancel.status).toBe(200);
    expect(mockStorage.cancelOnlineBooking).toHaveBeenCalledWith(7, 'synthetic');
  });

  it.each(ROLES)("%s gets the same 404 for another practice's booking as for a missing or malformed id: nothing created, changed or returned", async (role) => {
    signInAs(role);
    for (const id of ['8', '999', 'abc']) {
      for (const action of ['confirm', 'cancel']) {
        const res = await request(app).post(`/api/booking/bookings/${id}/${action}`).send({ reason: 'x' });
        expect(res.status, `${action} ${id}`).toBe(404);
        expect(res.body).toEqual({ message: 'Booking not found' });
      }
    }
    expect(mockStorage.createAppointment).not.toHaveBeenCalled();
    expect(mockStorage.confirmOnlineBooking).not.toHaveBeenCalled();
    expect(mockStorage.cancelOnlineBooking).not.toHaveBeenCalled();
  });

  it('a practice named in the request does not widen anyone, a platform admin included', async () => {
    signInAs('admin', { platform: true });
    const confirm = await request(app).post(`/api/booking/bookings/8/confirm?practiceId=${OTHER}`).send({ practiceId: OTHER });
    const cancel = await request(app).post(`/api/booking/bookings/8/cancel?practiceId=${OTHER}`).send({ practiceId: OTHER });
    expect(confirm.status).toBe(404);
    expect(cancel.status).toBe(404);
    expect(mockStorage.createAppointment).not.toHaveBeenCalled();
    expect(mockStorage.cancelOnlineBooking).not.toHaveBeenCalled();
  });

  it('an account with no practice is refused before the booking is read', async () => {
    signInAs('admin', { practiceId: null, platform: true });
    for (const action of ['confirm', 'cancel']) {
      const res = await request(app).post(`/api/booking/bookings/7/${action}`).send({});
      expect(res.status).toBe(403);
      expect(res.body).toEqual(NO_PRACTICE);
    }
    expect(mockStorage.getOnlineBooking).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- telehealth session for an appointment

describe('creating a telehealth session for an appointment', () => {
  const ownAppt = { id: 40, practiceId: OWN, patientId: 70, therapistId: 't-own', startTime: new Date('2026-12-10T15:00:00Z'), endTime: new Date('2026-12-10T16:00:00Z') };
  const theirAppt = { id: 41, practiceId: OTHER, patientId: 80, therapistId: 't-other', startTime: new Date('2026-12-10T15:00:00Z'), endTime: new Date('2026-12-10T16:00:00Z') };
  const theirSession = { id: 501, practiceId: OTHER, appointmentId: 41, roomName: 'room-theirs', hostUrl: '/telehealth/room/room-theirs?host=true', patientAccessCode: 'THEIRS' };

  beforeEach(() => {
    mockStorage.getAppointment.mockImplementation(async (id: number) => (id === 40 ? ownAppt : id === 41 ? theirAppt : undefined));
    mockStorage.getTelehealthSessionByAppointment.mockImplementation(async (id: number) => (id === 41 ? theirSession : undefined));
    mockStorage.createTelehealthSession.mockImplementation(async (s: any) => ({ id: 500, ...s }));
  });

  it.each(ROLES)('%s creates a session for an appointment of their own practice', async (role) => {
    signInAs(role);
    const res = await request(app).post('/api/telehealth/sessions').send({ appointmentId: 40 });
    expect(res.status).toBe(201);
    expect(mockStorage.createTelehealthSession).toHaveBeenCalledWith(expect.objectContaining({ practiceId: OWN, appointmentId: 40, patientId: 70 }));
  });

  it('an existing session of an own appointment is returned, not recreated', async () => {
    const existing = { id: 502, practiceId: OWN, appointmentId: 40, roomName: 'room-own' };
    mockStorage.getTelehealthSessionByAppointment.mockResolvedValue(existing);
    const res = await request(app).post('/api/telehealth/sessions').send({ appointmentId: 40 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(existing);
    expect(mockStorage.createTelehealthSession).not.toHaveBeenCalled();
  });

  it.each(ROLES)("%s gets the same 404 for another practice's appointment as for a missing, malformed or absent id", async (role) => {
    signInAs(role);
    for (const body of [{ appointmentId: 41 }, { appointmentId: 999 }, { appointmentId: 'abc' }, { appointmentId: null }, {}]) {
      const res = await request(app).post('/api/telehealth/sessions').send(body);
      expect(res.status, JSON.stringify(body)).toBe(404);
      expect(res.body).toEqual({ message: 'Appointment not found' });
    }
    // Neither the other practice's existing session nor a new one is touched.
    expect(mockStorage.getTelehealthSessionByAppointment).not.toHaveBeenCalled();
    expect(mockStorage.createTelehealthSession).not.toHaveBeenCalled();
  });

  it('a practice named in the request does not widen anyone, a platform admin included', async () => {
    signInAs('admin', { platform: true });
    const res = await request(app).post(`/api/telehealth/sessions?practiceId=${OTHER}`).send({ appointmentId: 41, practiceId: OTHER });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Appointment not found' });
    expect(mockStorage.getTelehealthSessionByAppointment).not.toHaveBeenCalled();
    expect(mockStorage.createTelehealthSession).not.toHaveBeenCalled();
  });

  it('an account with no practice is refused before the appointment is read', async () => {
    signInAs('admin', { practiceId: null, platform: true });
    const res = await request(app).post('/api/telehealth/sessions').send({ appointmentId: 40 });
    expect(res.status).toBe(403);
    expect(res.body).toEqual(NO_PRACTICE);
    expect(mockStorage.getAppointment).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- superbill

describe('creating a superbill', () => {
  const LINE = [{ cptCodeId: 1, units: 2 }];

  beforeEach(() => {
    mockStorage.getPatient.mockImplementation(async (id: number) =>
      id === 70 ? { id: 70, practiceId: OWN } : id === 71 ? { id: 71, practiceId: OWN } : id === 80 ? { id: 80, practiceId: OTHER } : undefined);
    mockStorage.getTreatmentSession.mockImplementation(async (id: number) =>
      id === 300 ? { id: 300, practiceId: OWN, patientId: 70 }
        : id === 301 ? { id: 301, practiceId: OWN, patientId: 71 }
        : id === 310 ? { id: 310, practiceId: OTHER, patientId: 80 }
        : id === 311 ? { id: 311, practiceId: OTHER, patientId: 70 }
        : undefined);
    mockStorage.getCptCodes.mockResolvedValue([{ id: 1, code: '97530', description: 'Synthetic' }]);
    mockStorage.getIcd10Codes.mockResolvedValue([]);
    mockStorage.resolvePracticeCptRate.mockResolvedValue('100.00');
    mockStorage.createClaim.mockImplementation(async (c: any) => ({ id: 600, ...c }));
    mockStorage.createClaimLineItem.mockImplementation(async (l: any) => ({ id: 601, ...l }));
  });

  it.each(ROLES)('%s creates one for a patient of their own practice, with or without that patient\'s session', async (role) => {
    signInAs(role);
    const plain = await request(app).post('/api/superbills').send({ patientId: 70, lineItems: LINE });
    expect(plain.status).toBe(200);
    expect(mockStorage.createClaim).toHaveBeenLastCalledWith(expect.objectContaining({ practiceId: OWN, patientId: 70, sessionId: null, totalAmount: '200.00' }));

    const withSession = await request(app).post('/api/superbills').send({ patientId: '70', sessionId: 300, lineItems: LINE });
    expect(withSession.status).toBe(200);
    expect(mockStorage.createClaim).toHaveBeenLastCalledWith(expect.objectContaining({ practiceId: OWN, patientId: 70, sessionId: 300 }));
    expect(mockStorage.resolvePracticeCptRate).toHaveBeenCalledWith(OWN, 1);
  });

  it.each(ROLES)("%s gets the same 404 for another practice's patient as for a missing or malformed one, and nothing is priced or written", async (role) => {
    signInAs(role);
    for (const patientId of [80, 999, 'abc']) {
      const res = await request(app).post('/api/superbills').send({ patientId, lineItems: LINE });
      expect(res.status, String(patientId)).toBe(404);
      expect(res.body).toEqual({ message: 'Patient not found' });
    }
    expect(mockStorage.resolvePracticeCptRate).not.toHaveBeenCalled();
    expect(mockStorage.createClaim).not.toHaveBeenCalled();
    expect(mockStorage.createClaimLineItem).not.toHaveBeenCalled();
  });

  it.each([
    ["another practice's session", 310],
    ["a session filed under another practice for this patient", 311],
    ["another patient's session in the caller's own practice", 301],
    ['a session that does not exist', 999],
    ['a malformed session id', 'abc'],
  ])('an own patient with %s is answered 404 and nothing is written', async (_what, sessionId) => {
    const res = await request(app).post('/api/superbills').send({ patientId: 70, sessionId, lineItems: LINE });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Session not found' });
    expect(mockStorage.createClaim).not.toHaveBeenCalled();
  });

  it('a practice named in the request does not widen anyone, a platform admin included', async () => {
    signInAs('admin', { platform: true });
    const theirs = await request(app).post(`/api/superbills?practiceId=${OTHER}`).send({ patientId: 80, practiceId: OTHER, lineItems: LINE });
    expect(theirs.status).toBe(404);
    expect(mockStorage.createClaim).not.toHaveBeenCalled();

    const own = await request(app).post(`/api/superbills?practiceId=${OTHER}`).send({ patientId: 70, practiceId: OTHER, lineItems: LINE });
    expect(own.status).toBe(200);
    expect(mockStorage.createClaim).toHaveBeenCalledWith(expect.objectContaining({ practiceId: OWN, patientId: 70 }));
    expect(mockStorage.resolvePracticeCptRate).toHaveBeenCalledWith(OWN, 1);
  });

  it('the required-field answer is unchanged, and an account with no practice is refused first', async () => {
    const bad = await request(app).post('/api/superbills').send({ patientId: 70, lineItems: [] });
    expect(bad.status).toBe(400);

    signInAs('admin', { practiceId: null, platform: true });
    const res = await request(app).post('/api/superbills').send({ patientId: 70, lineItems: LINE });
    expect(res.status).toBe(403);
    expect(res.body).toEqual(NO_PRACTICE);
    expect(mockStorage.getPatient).not.toHaveBeenCalled();
  });
});
