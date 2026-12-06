import { describe, it, expect } from 'vitest';
import { coerceTimestamps, InvalidFieldError, pickAllowed, stripImmutable } from '../utils/sanitizeUpdate';

describe('stripImmutable', () => {
  it('removes identity/ownership/audit columns (camel + snake)', () => {
    const out = stripImmutable({
      id: 9, practiceId: 2, practice_id: 2, patientId: 5, patient_id: 5,
      userId: 'u', createdAt: 't', updatedAt: 't', deletedAt: 't', integrityHash: 'h',
      status: 'active', notes: 'keep me',
    });
    expect(out).toEqual({ status: 'active', notes: 'keep me' });
  });

  it('blocks extra columns when requested', () => {
    expect(stripImmutable({ therapistId: 'x', plan: 'p' }, ['therapistId'])).toEqual({ plan: 'p' });
  });

  it('is null/garbage safe', () => {
    expect(stripImmutable(null as any)).toEqual({});
    expect(stripImmutable(undefined as any)).toEqual({});
  });

  it('does not block a normal re-parent attempt from sneaking through', () => {
    const out = stripImmutable({ practiceId: 999, foo: 1 });
    expect(out).not.toHaveProperty('practiceId');
  });
});

describe('pickAllowed', () => {
  const ALLOWED = ['name', 'notes', 'isActive'] as const;

  it('keeps only the listed fields, whatever else the body carries', () => {
    const out = pickAllowed({ name: 'n', notes: null, isActive: false, id: 9, practiceId: 2, patientId: 5, createdAt: 't', anything: 'else' }, ALLOWED);
    expect(out).toEqual({ name: 'n', notes: null, isActive: false });
  });

  it('does not invent a field the body did not send', () => {
    expect(pickAllowed({ name: 'n' }, ALLOWED)).toEqual({ name: 'n' });
    expect(pickAllowed({}, ALLOWED)).toEqual({});
  });

  it('reads own fields only, and answers nothing for a body that is not an object', () => {
    expect(pickAllowed(Object.create({ name: 'inherited' }), ALLOWED)).toEqual({});
    for (const body of [null, undefined, 'name', 7, ['name'], true]) expect(pickAllowed(body, ALLOWED)).toEqual({});
  });
});

describe('coerceTimestamps', () => {
  it('turns a date string or number into a Date, and leaves other fields alone', () => {
    const updates: Record<string, any> = { expiresAt: '2027-03-01T00:00:00Z', other: '2027-03-01T00:00:00Z', at: 0 };
    coerceTimestamps(updates, ['expiresAt', 'at', 'absent']);
    expect(updates.expiresAt).toEqual(new Date('2027-03-01T00:00:00Z'));
    expect(updates.at).toEqual(new Date(0));
    expect(updates.other).toBe('2027-03-01T00:00:00Z');
    expect(updates).not.toHaveProperty('absent');
  });

  it('clears the field for null or an empty string', () => {
    const updates: Record<string, any> = { a: null, b: '' };
    coerceTimestamps(updates, ['a', 'b']);
    expect(updates).toEqual({ a: null, b: null });
  });

  it('refuses a value that is not a date, naming the field', () => {
    for (const value of ['not a date', {}, [], true, NaN]) {
      expect(() => coerceTimestamps({ expiresAt: value }, ['expiresAt'])).toThrow(InvalidFieldError);
    }
    try {
      coerceTimestamps({ expiresAt: 'nope' }, ['expiresAt']);
    } catch (error) {
      expect((error as InvalidFieldError).field).toBe('expiresAt');
      expect((error as Error).message).toBe('expiresAt is not a valid date');
    }
  });
});
