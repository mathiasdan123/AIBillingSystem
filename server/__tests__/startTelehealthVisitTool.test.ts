/** Blanche's start_telehealth_visit (shared by the in-app assistant and MCP). */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockStorage } = vi.hoisted(() => ({
  mockStorage: {
    getAppointment: vi.fn(), getUser: vi.fn(), getPractice: vi.fn(), updateAppointment: vi.fn(),
    getTelehealthSessionByAppointment: vi.fn(), createTelehealthSession: vi.fn(),
    generateTelehealthRoomName: vi.fn(() => 'session-room-1'), generatePatientAccessCode: vi.fn(() => 'ABCD2345'),
  },
}));
vi.mock('../storage', () => ({ storage: mockStorage }));
import { prepareTelehealthVisit } from '../services/telehealthVisit';

const appt = (over: any = {}) => ({
  id: 5, practiceId: 1, patientId: 9, therapistId: 'u1', isTelehealth: true, status: 'scheduled',
  startTime: new Date(), endTime: new Date(), ...over,
});
const input = { appointmentId: 5, practiceId: 1, userId: 'u1' };

beforeEach(() => {
  vi.clearAllMocks();
  process.env.APP_URL = 'https://app.example.test';
  process.env.ZOOM_VIDEO_SDK_KEY = 'k';
  process.env.ZOOM_VIDEO_SDK_SECRET = 'super-secret-value';
  process.env.NODE_ENV = 'test';
  mockStorage.getAppointment.mockResolvedValue(appt());
  mockStorage.getUser.mockResolvedValue({ id: 'u1', role: 'therapist' });
  mockStorage.getPractice.mockResolvedValue({ id: 1, isDemo: false });
  mockStorage.getTelehealthSessionByAppointment.mockResolvedValue({
    id: 77, status: 'scheduled', patientAccessCode: 'ABCD2345', scheduledStart: new Date(), patientJoinedAt: null,
  });
});

describe('prepareTelehealthVisit', () => {
  it('returns the visit page and the family link, and no credentials', async () => {
    const v = await prepareTelehealthVisit(input);
    expect(v).toMatchObject({ action: 'start', hostVisitPath: '/telehealth/visit/5', familyJoinUrl: 'https://app.example.test/join/ABCD2345' });
    expect(JSON.stringify(v)).not.toMatch(/super-secret-value|token/i);
  });

  it('says rejoin when the visit is already running', async () => {
    mockStorage.getTelehealthSessionByAppointment.mockResolvedValue({ id: 77, status: 'in_progress', patientAccessCode: 'ABCD2345', scheduledStart: new Date() });
    expect((await prepareTelehealthVisit(input)).action).toBe('rejoin');
  });

  it('is scoped: other practice, other therapist and billing users are refused', async () => {
    mockStorage.getAppointment.mockResolvedValue(appt({ practiceId: 2 }));
    await expect(prepareTelehealthVisit(input)).rejects.toThrow(/not found/i);
    mockStorage.getAppointment.mockResolvedValue(appt({ therapistId: 'other' }));
    await expect(prepareTelehealthVisit(input)).rejects.toThrow(/therapist or a practice admin/);
    mockStorage.getUser.mockResolvedValue({ id: 'u1', role: 'billing' });
    mockStorage.getAppointment.mockResolvedValue(appt({ therapistId: 'other' }));
    await expect(prepareTelehealthVisit(input)).rejects.toThrow(/therapist or a practice admin/);
  });

  it('will not silently convert an in-person appointment, but converts when asked', async () => {
    mockStorage.getAppointment.mockResolvedValue(appt({ isTelehealth: false }));
    await expect(prepareTelehealthVisit(input)).rejects.toThrow(/not marked as a telehealth/);
    expect(mockStorage.updateAppointment).not.toHaveBeenCalled();
    await prepareTelehealthVisit({ ...input, markAsTelehealth: true });
    expect(mockStorage.updateAppointment).toHaveBeenCalledWith(5, { isTelehealth: true });
  });

  it('honours the no-BAA gate in production', async () => {
    process.env.NODE_ENV = 'production';
    await expect(prepareTelehealthVisit(input)).rejects.toThrow(/business associate/);
  });
});
