/**
 * Zoom token routes: who may get a token, and when.
 *  - host token: only the appointment's therapist or a practice admin
 *  - family token: only after the therapist has started
 *  - neither response ever carries the SDK secret
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const OWN = 22;
const { mockStorage, authCtx } = vi.hoisted(() => ({
  authCtx: { practiceId: 22 as number | null, userId: 'u1' },
  mockStorage: {
    getUser: vi.fn(), getAppointment: vi.fn(), getPractice: vi.fn(), getPatient: vi.fn(),
    getTelehealthSessionByAppointment: vi.fn(), getTelehealthSessionByAccessCode: vi.fn(),
    createTelehealthSession: vi.fn(), startTelehealthSession: vi.fn(),
    generateTelehealthRoomName: vi.fn(() => 'session-room-1'), generatePatientAccessCode: vi.fn(() => 'ABCD2345'),
  },
}));
vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: {}, getDb: () => ({}) }));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../middleware/rate-limiter', () => ({
  telehealthJoinLimiter: (_q: any, _s: any, n: any) => n(),
  telehealthTokenLimiter: (_q: any, _s: any, n: any) => n(),
}));
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: authCtx.userId } };
    req.userPracticeId = authCtx.practiceId;
    next();
  },
}));

import telehealthRouter from '../routes/telehealth';

const app = express();
app.use(express.json());
app.use('/api', telehealthRouter);

const future = (mins: number) => new Date(Date.now() + mins * 60_000);
const appt = (over: any = {}) => ({
  id: 5, practiceId: OWN, patientId: 9, therapistId: 'u1', isTelehealth: true, status: 'scheduled',
  startTime: future(5), endTime: future(50), ...over,
});
const session = (over: any = {}) => ({
  id: 77, practiceId: OWN, appointmentId: 5, patientId: 9, roomName: 'session-room-1', patientAccessCode: 'ABCD2345',
  status: 'scheduled', scheduledStart: future(5), scheduledEnd: future(50), therapistJoinedAt: null, ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ZOOM_VIDEO_SDK_KEY = 'k';
  process.env.ZOOM_VIDEO_SDK_SECRET = 'super-secret-value';
  process.env.NODE_ENV = 'test';
  authCtx.practiceId = OWN;
  authCtx.userId = 'u1';
  mockStorage.getUser.mockResolvedValue({ id: 'u1', role: 'therapist', firstName: 'Tess', lastName: 'Therapist' });
  mockStorage.getAppointment.mockResolvedValue(appt());
  mockStorage.getPractice.mockResolvedValue({ id: OWN, isDemo: false });
  mockStorage.getTelehealthSessionByAppointment.mockResolvedValue(session());
  mockStorage.startTelehealthSession.mockResolvedValue({});
  mockStorage.getPatient.mockResolvedValue({ id: 9, firstName: 'Pat' });
});

const hostPost = () => request(app).post('/api/telehealth/appointments/5/zoom-token');

describe('POST /telehealth/appointments/:id/zoom-token (host)', () => {
  it('gives the appointment\'s therapist a host token and marks the visit started', async () => {
    const res = await hostPost();
    expect(res.status).toBe(200);
    expect(res.body.role).toBe('host');
    expect(JSON.parse(Buffer.from(res.body.token.split('.')[1], 'base64url').toString()).role_type).toBe(1);
    expect(mockStorage.startTelehealthSession).toHaveBeenCalledWith(77, true);
    expect(JSON.stringify(res.body)).not.toContain('super-secret-value');
  });

  it('treats another practice\'s appointment as not found', async () => {
    mockStorage.getAppointment.mockResolvedValue(appt({ practiceId: 11 }));
    expect((await hostPost()).status).toBe(404);
    expect(mockStorage.startTelehealthSession).not.toHaveBeenCalled();
  });

  it('refuses a billing user and a different therapist, allows an admin', async () => {
    mockStorage.getUser.mockResolvedValue({ id: 'u2', role: 'billing' }); // not the appointment's therapist
    expect((await hostPost()).status).toBe(403);
    mockStorage.getUser.mockResolvedValue({ id: 'u1', role: 'therapist' });
    mockStorage.getAppointment.mockResolvedValue(appt({ therapistId: 'someone-else' }));
    expect((await hostPost()).status).toBe(403);
    mockStorage.getUser.mockResolvedValue({ id: 'u1', role: 'admin' });
    expect((await hostPost()).status).toBe(200);
  });

  it('refuses an in-person or cancelled appointment', async () => {
    mockStorage.getAppointment.mockResolvedValue(appt({ isTelehealth: false }));
    expect((await hostPost()).status).toBe(400);
    mockStorage.getAppointment.mockResolvedValue(appt({ status: 'cancelled' }));
    expect((await hostPost()).status).toBe(400);
  });

  it('is unavailable until configured, and for real practices in production without a BAA', async () => {
    delete process.env.ZOOM_VIDEO_SDK_SECRET;
    expect((await hostPost()).status).toBe(503);
    process.env.ZOOM_VIDEO_SDK_SECRET = 'x';
    process.env.NODE_ENV = 'production';
    const res = await hostPost();
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('VIDEO_BAA_REQUIRED');
  });
});

describe('POST /public/telehealth/zoom-token/:code (family)', () => {
  const famPost = () => request(app).post('/api/public/telehealth/zoom-token/abcd2345');

  it('makes the family wait until the therapist has started', async () => {
    mockStorage.getTelehealthSessionByAccessCode.mockResolvedValue(session());
    const res = await famPost();
    expect(res.status).toBe(409);
    expect(res.body.waiting).toBe(true);
    expect(res.body.token).toBeUndefined();
  });

  it('issues a participant token (not host) once the therapist is in', async () => {
    mockStorage.getTelehealthSessionByAccessCode.mockResolvedValue(
      session({ status: 'in_progress', therapistJoinedAt: new Date() }));
    const res = await famPost();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ role: 'participant', userName: 'Pat', sessionName: 'session-room-1' });
    expect(JSON.parse(Buffer.from(res.body.token.split('.')[1], 'base64url').toString()).role_type).toBe(0);
    expect(JSON.stringify(res.body)).not.toContain('super-secret-value');
  });

  it('rejects an unknown code and a finished session', async () => {
    mockStorage.getTelehealthSessionByAccessCode.mockResolvedValue(undefined);
    expect((await famPost()).status).toBe(404);
    mockStorage.getTelehealthSessionByAccessCode.mockResolvedValue(session({ status: 'completed' }));
    expect((await famPost()).status).toBe(400);
  });
});
