/** Telehealth in reminders and on the claim. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockStorage, dbQueue, inserted } = vi.hoisted(() => ({
  mockStorage: {
    getTelehealthSessionByAppointment: vi.fn(), createTelehealthSession: vi.fn(),
    generateTelehealthRoomName: vi.fn(() => 'session-room-1'), generatePatientAccessCode: vi.fn(() => 'ABCD2345'),
  },
  dbQueue: [] as any[][],
  inserted: [] as any[],
}));
vi.mock('../db', () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => dbQueue.shift() ?? [] }) }),
    insert: () => ({ values: (v: any) => ({ returning: async () => { inserted.push(v); return [{ id: 1, ...v }]; } }) }),
  },
  getDb: () => ({}),
}));
vi.mock('../services/cacheService', () => ({
  cache: { del: vi.fn(), delPattern: vi.fn(), wrap: vi.fn() },
  CacheKeys: new Proxy({}, { get: () => () => 'key' }),
  CacheTTL: new Proxy({}, { get: () => 60 }),
}));
vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { reminderJoinUrl } from '../services/telehealthVisit';
import { appointmentReminder } from '../services/emailTemplates';
import { createClaim, sessionWasTelehealth } from '../storage/claims';

beforeEach(() => {
  vi.clearAllMocks();
  process.env.APP_URL = 'https://app.example.test';
});

describe('reminder join link', () => {
  const telehealth = { id: 5, practiceId: 1, patientId: 9, therapistId: 'u1', isTelehealth: true, startTime: new Date(), endTime: new Date() };

  it('is null for an in-person appointment and creates no session', async () => {
    expect(await reminderJoinUrl({ ...telehealth, isTelehealth: false })).toBeNull();
    expect(mockStorage.createTelehealthSession).not.toHaveBeenCalled();
  });

  it('reuses the existing session\'s access code', async () => {
    mockStorage.getTelehealthSessionByAppointment.mockResolvedValue({ patientAccessCode: 'ZZZZ2222' });
    expect(await reminderJoinUrl(telehealth)).toBe('https://app.example.test/join/ZZZZ2222');
  });

  it('creates the session (recording off) when none exists', async () => {
    mockStorage.getTelehealthSessionByAppointment.mockResolvedValue(undefined);
    mockStorage.createTelehealthSession.mockResolvedValue({ patientAccessCode: 'ABCD2345' });
    expect(await reminderJoinUrl(telehealth)).toBe('https://app.example.test/join/ABCD2345');
    expect(mockStorage.createTelehealthSession.mock.calls[0][0]).toMatchObject({ recordingEnabled: false, status: 'scheduled' });
  });

  it('never throws: a failure just means no link', async () => {
    mockStorage.getTelehealthSessionByAppointment.mockRejectedValue(new Error('db down'));
    expect(await reminderJoinUrl(telehealth)).toBeNull();
  });
});

describe('reminder email', () => {
  const data = { patientName: 'Pat', appointmentDate: new Date('2026-12-20T15:00:00Z'), appointmentTime: '10:00 AM', practiceName: 'Test Practice' };

  it('includes the join link and video wording for a video visit', () => {
    const out = appointmentReminder({ ...data, telehealthJoinUrl: 'https://app.example.test/join/ABCD2345' });
    expect(out.html).toContain('https://app.example.test/join/ABCD2345');
    expect(out.text).toContain('https://app.example.test/join/ABCD2345');
    expect(out.text).not.toMatch(/arrive 10-15 minutes early/);
  });

  it('is unchanged for an in-person visit', () => {
    const out = appointmentReminder(data);
    expect(out.text).toMatch(/arrive 10-15 minutes early/);
    expect(out.html).not.toMatch(/video visit/i);
  });
});

describe('claim telehealth flag follows the session\'s visit', () => {
  const session = { id: 3, practiceId: 1, patientId: 9, therapistId: 'u1', sessionDate: '2026-12-14' };
  // noon local-ish on the session day, safe in any US zone
  const appt = (over: any = {}) => ({ id: 1, therapistId: 'u1', status: 'scheduled', startTime: new Date('2026-12-14T17:00:00Z'), ...over });

  beforeEach(() => { dbQueue.length = 0; inserted.length = 0; process.env.BUSINESS_TIME_ZONE = 'America/New_York'; });

  it('is true when that patient has a telehealth appointment that day with that therapist', async () => {
    dbQueue.push([session], [appt()]);
    expect(await sessionWasTelehealth(3)).toBe(true);
  });

  it('is false for a cancelled visit, another therapist, another day, or no appointment', async () => {
    dbQueue.push([session], [appt({ status: 'cancelled' })]);
    expect(await sessionWasTelehealth(3)).toBe(false);
    dbQueue.push([session], [appt({ therapistId: 'other' })]);
    expect(await sessionWasTelehealth(3)).toBe(false);
    dbQueue.push([session], [appt({ startTime: new Date('2026-12-16T17:00:00Z') })]);
    expect(await sessionWasTelehealth(3)).toBe(false);
    dbQueue.push([session], []);
    expect(await sessionWasTelehealth(3)).toBe(false);
  });

  it('createClaim derives the flag from the session, but an explicit value wins', async () => {
    dbQueue.push([session], [appt()]);
    await createClaim({ practiceId: 1, patientId: 9, sessionId: 3, totalAmount: '10.00' } as any);
    expect(inserted[0].isTelehealth).toBe(true);
    await createClaim({ practiceId: 1, patientId: 9, sessionId: 3, totalAmount: '10.00', isTelehealth: false } as any);
    expect(inserted[1].isTelehealth).toBe(false);
    await createClaim({ practiceId: 1, patientId: 9, totalAmount: '10.00' } as any); // no session: left to the default
    expect(inserted[2].isTelehealth).toBeUndefined();
  });
});
