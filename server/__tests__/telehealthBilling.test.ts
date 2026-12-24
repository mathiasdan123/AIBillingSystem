import { describe, it, expect } from 'vitest';
import { resolvePlaceOfService, resolveLineModifiers } from '../services/telehealthBilling';
import { build837P } from '../services/stediService';

const base = (over: Record<string, unknown> = {}): any => ({
  claimId: 'CLM1',
  totalAmount: 150,
  placeOfService: '11',
  dateOfService: '2026-03-01',
  patient: {
    firstName: 'Test', lastName: 'Patient', dateOfBirth: '1990-05-15', gender: 'F',
    address: { line1: '1 Test St', city: 'Springfield', state: 'IL', zip: '62701' }, memberId: 'M1',
  },
  provider: {
    npi: '1234567890', taxId: '123456789', organizationName: 'Test Practice',
    address: { line1: '2 Test Ave', city: 'Springfield', state: 'IL', zip: '62702' },
  },
  payer: { id: '60054', name: 'Aetna' },
  serviceLines: [
    { procedureCode: '90837', modifiers: [], diagnosisCodes: ['F41.1'], amount: 150, units: 1, dateOfService: '2026-03-01' },
    { procedureCode: '90834', modifiers: ['59'], diagnosisCodes: ['F41.1'], amount: 100, units: 1, dateOfService: '2026-03-01' },
  ],
  diagnosisCodes: ['F41.1'],
  ...over,
});

const pos = (p: any) => p.claimInformation.placeOfServiceCode;
const mods = (p: any) => p.claimInformation.serviceLines.map((l: any) => l.professionalService.procedureModifiers);

describe('telehealth billing rules', () => {
  it('files place of service 10 for telehealth, the requested code otherwise', () => {
    expect(resolvePlaceOfService(true, '11')).toBe('10');
    expect(resolvePlaceOfService(false, '11')).toBe('11');
    expect(resolvePlaceOfService(undefined, '12')).toBe('12');
    expect(resolvePlaceOfService(undefined)).toBe('11');
  });

  it('adds 95 after existing modifiers, once', () => {
    expect(resolveLineModifiers([], true)).toEqual(['95']);
    expect(resolveLineModifiers(['59'], true)).toEqual(['59', '95']);
    expect(resolveLineModifiers(['95'], true)).toEqual(['95']);
    expect(resolveLineModifiers(['gt'], true)).toEqual(['GT']); // an explicit telehealth modifier wins
  });

  it('leaves in-person lines alone and never exceeds four modifiers', () => {
    expect(resolveLineModifiers(['59'], false)).toEqual(['59']);
    expect(resolveLineModifiers([], false)).toEqual([]);
    expect(resolveLineModifiers(['A1', 'B2', 'C3', 'D4'], true)).toEqual(['A1', 'B2', 'C3', 'D4']);
  });

  it('the 837P for a telehealth claim carries POS 10 and 95 on every line', () => {
    const payload = build837P(base({ isTelehealth: true }));
    expect(pos(payload)).toBe('10');
    expect(mods(payload)).toEqual([['95'], ['59', '95']]);
  });

  it('the 837P for an in-person claim is unchanged', () => {
    const payload = build837P(base());
    expect(pos(payload)).toBe('11');
    expect(mods(payload)).toEqual([undefined, ['59']]);
  });
});
