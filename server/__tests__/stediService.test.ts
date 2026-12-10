import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// submitClaim now refuses without a practice context (and in sandbox mode),
// so these transport-level tests run against a practice in live mode.
const { mockStorage } = vi.hoisted(() => ({
  mockStorage: { getPractice: vi.fn(async () => ({ id: 1, sandboxMode: false })) },
}));
vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../services/phiEncryptionService', () => ({
  decryptField: (v: any) => v,
  encryptField: (v: any) => v,
}));

// Save original env
const originalEnv = { ...process.env };

describe('stediService', () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.STEDI_API_KEY = 'test-api-key-123';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  describe('isStediConfigured', () => {
    it('returns true when STEDI_API_KEY is set', async () => {
      const { isStediConfigured } = await import('../services/stediService');
      expect(isStediConfigured()).toBe(true);
    });

    it('returns false when STEDI_API_KEY is not set', async () => {
      delete process.env.STEDI_API_KEY;
      const { isStediConfigured } = await import('../services/stediService');
      expect(isStediConfigured()).toBe(false);
    });
  });

  describe('PAYER_IDS', () => {
    it('contains common insurance payer IDs', async () => {
      const { PAYER_IDS } = await import('../services/stediService');
      expect(PAYER_IDS.aetna).toBe('60054');
      expect(PAYER_IDS.cigna).toBe('62308');
      expect(PAYER_IDS.medicare).toBe('CMS');
      expect(PAYER_IDS.united).toBe('87726');
    });
  });

  describe('checkEligibility', () => {
    const sampleRequest = {
      subscriber: {
        memberId: 'MEM123',
        firstName: 'Jane',
        lastName: 'Doe',
        dateOfBirth: '1990-05-15',
      },
      provider: {
        npi: '1234567890',
        organizationName: 'Test Practice',
      },
      payer: {
        id: '60054',
        name: 'Aetna',
      },
    };

    it('returns active status for valid eligibility response', async () => {
      const mockResponse = {
        ok: true,
        json: vi.fn().mockResolvedValue({
          benefitsInformation: [
            { code: '1', informationCode: 'A' },
          ],
          planInformation: {
            planName: 'Aetna Gold',
            groupNumber: 'GRP456',
          },
        }),
      };
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mockResponse));

      const { checkEligibility } = await import('../services/stediService');
      const result = await checkEligibility(sampleRequest);

      expect(result.status).toBe('active');
      expect(result.planName).toBe('Aetna Gold');
      expect(result.groupNumber).toBe('GRP456');
    });

    it('returns inactive status when inactive benefit found', async () => {
      const mockResponse = {
        ok: true,
        json: vi.fn().mockResolvedValue({
          benefitsInformation: [
            { code: '6', informationCode: 'I' },
          ],
        }),
      };
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mockResponse));

      const { checkEligibility } = await import('../services/stediService');
      const result = await checkEligibility(sampleRequest);

      expect(result.status).toBe('inactive');
    });

    it('returns unknown status with errors on API error response', async () => {
      const mockResponse = {
        ok: false,
        json: vi.fn().mockResolvedValue({ message: 'Invalid payer ID' }),
      };
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mockResponse));

      const { checkEligibility } = await import('../services/stediService');
      const result = await checkEligibility(sampleRequest);

      expect(result.status).toBe('unknown');
      expect(result.errors).toContain('Invalid payer ID');
    });

    it('handles network errors gracefully', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Network timeout')));

      const { checkEligibility } = await import('../services/stediService');
      const result = await checkEligibility(sampleRequest);

      expect(result.status).toBe('unknown');
      expect(result.errors).toContain('Network timeout');
      expect(result.raw).toBeNull();
    });

    it('sends correct authorization header', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({ benefitsInformation: [] }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const { checkEligibility } = await import('../services/stediService');
      await checkEligibility(sampleRequest);

      const callArgs = mockFetch.mock.calls[0];
      // The Change-compatible path that actually exists on Stedi's API.
      // The old '/eligibility-checks' short path 404'd in production
      // (2026-08-18) — every call through this service silently failed.
      expect(callArgs[0]).toContain('/change/medicalnetwork/eligibility/v3');
      const headers = callArgs[1].headers;
      expect(headers.Authorization).toBe('Key test-api-key-123');
      expect(headers['Content-Type']).toBe('application/json');
    });

    it('includes dependent info when patient is not self', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({ benefitsInformation: [] }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const requestWithDependent = {
        ...sampleRequest,
        patient: {
          firstName: 'Child',
          lastName: 'Doe',
          dateOfBirth: '2015-03-20',
          relationshipToSubscriber: 'child' as const,
        },
      };

      const { checkEligibility } = await import('../services/stediService');
      await checkEligibility(requestWithDependent);

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.dependent).toBeDefined();
      expect(body.dependent.firstName).toBe('Child');
      expect(body.dependent.relationshipCode).toBe('19'); // child code
    });

    it('parses copay and deductible from response', async () => {
      const mockResponse = {
        ok: true,
        json: vi.fn().mockResolvedValue({
          benefitsInformation: [
            { code: '1', informationCode: 'A' },
            { code: 'B', amount: 30, serviceTypeCode: '98' },
            { code: 'C', amount: 1500, remainingAmount: 800 },
            { code: 'G', amount: 5000, remainingAmount: 3000 },
            { code: 'A', percent: 20 },
          ],
        }),
      };
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mockResponse));

      const { checkEligibility } = await import('../services/stediService');
      const result = await checkEligibility(sampleRequest);

      expect(result.copay?.primary).toBe(30);
      expect(result.deductible?.individual).toBe(1500);
      expect(result.deductible?.remaining).toBe(800);
      expect(result.outOfPocketMax?.individual).toBe(5000);
      expect(result.coinsurance).toBe(20);
    });
  });

  describe('submitClaim', () => {
    const sampleClaim = {
      claimId: 'CLM001',
      totalAmount: 150.00,
      placeOfService: '11',
      dateOfService: '2026-03-01',
      patient: {
        firstName: 'Jane',
        lastName: 'Doe',
        dateOfBirth: '1990-05-15',
        gender: 'F' as const,
        address: { line1: '123 Main St', city: 'Springfield', state: 'IL', zip: '62701' },
        memberId: 'MEM123',
      },
      provider: {
        npi: '1234567890',
        taxId: '123456789',
        organizationName: 'Test Practice',
        address: { line1: '456 Oak Ave', city: 'Springfield', state: 'IL', zip: '62702' },
      },
      payer: { id: '60054', name: 'Aetna' },
      serviceLines: [
        {
          procedureCode: '90837',
          diagnosisCodes: ['F41.1'],
          amount: 150.00,
          units: 1,
          dateOfService: '2026-03-01',
        },
      ],
      diagnosisCodes: ['F41.1'],
    };

    it('returns success on accepted claim', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({ claimId: 'STEDI-001' }),
      }));

      const { submitClaim } = await import('../services/stediService');
      const result = await submitClaim(sampleClaim, 1);

      expect(result.success).toBe(true);
      expect(result.status).toBe('accepted');
      expect(result.stediClaimId).toBe('STEDI-001');
      expect(result.claimId).toBe('CLM001');
    });

    it('returns rejected status on API error', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        json: vi.fn().mockResolvedValue({ message: 'Invalid NPI' }),
      }));

      const { submitClaim } = await import('../services/stediService');
      const result = await submitClaim(sampleClaim, 1);

      expect(result.success).toBe(false);
      expect(result.status).toBe('rejected');
      expect(result.errors).toContain('Invalid NPI');
    });

    it('handles network errors on claim submission', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Connection refused')));

      const { submitClaim } = await import('../services/stediService');
      const result = await submitClaim(sampleClaim, 1);

      expect(result.success).toBe(false);
      expect(result.status).toBe('rejected');
      expect(result.errors).toContain('Connection refused');
    });

    it('logs only status, a listed code and a fixed summary when the clearinghouse refuses a claim', async () => {
      const refusal = {
        message: 'Member MEM123 (Jane Doe) was not found',
        code: 'MEM123',
        errors: [{ path: 'subscriber.memberId', value: 'MEM123' }],
        request: { subscriber: { firstName: 'Jane', lastName: 'Doe' } },
      };
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: vi.fn().mockResolvedValue(refusal),
      }));
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const logger = (await import('../services/logger')).default;
      const logSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined as any);

      const { submitClaim } = await import('../services/stediService');
      const result = await submitClaim(sampleClaim, 1);

      // The caller still gets the clearinghouse's own words; the log does not.
      expect(result.errors).toContain('Member MEM123 (Jane Doe) was not found');
      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(logSpy.mock.calls[0][1]).toEqual({
        summary: 'The clearinghouse refused the claim.',
        status: 400,
        code: 'unlisted',
      });
      const everything = JSON.stringify([logSpy.mock.calls, consoleSpy.mock.calls]);
      expect(everything).not.toContain('MEM123');
      expect(everything).not.toContain('Jane');
      expect(everything).not.toContain('Doe');
    });

    it('logs only a listed code and a fixed summary for a transport failure', async () => {
      const failure: any = new Error('Connection refused while sending MEM123 for Jane Doe');
      failure.code = 'ECONNREFUSED';
      failure.request = { body: JSON.stringify({ subscriber: { memberId: 'MEM123' } }) };
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(failure));
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const logger = (await import('../services/logger')).default;
      const logSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined as any);

      const { submitClaim } = await import('../services/stediService');
      await submitClaim(sampleClaim, 1);

      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(logSpy.mock.calls[0][1]).toEqual({
        summary: 'The claim request did not complete.',
        status: undefined,
        code: 'ECONNREFUSED',
      });
      const everything = JSON.stringify([logSpy.mock.calls, consoleSpy.mock.calls]);
      expect(everything).not.toContain('MEM123');
      expect(everything).not.toContain('Jane');
    });
  });

  describe('failure logging on the eligibility path', () => {
    const eligibilityRequest = {
      payer: { id: '60054', name: 'Aetna' },
      provider: { npi: '1234567890', organizationName: 'Test Practice' },
      subscriber: { memberId: 'MEM123', firstName: 'Jane', lastName: 'Doe', dateOfBirth: '1990-05-15' },
    } as any;

    for (const fn of ['checkEligibility'] as const) {
      it(`${fn}: a refusal and a transport failure log no submitted value`, async () => {
        const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const logger = (await import('../services/logger')).default;
        const logSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined as any);
        const svc: any = await import('../services/stediService');
        if (typeof svc[fn] !== 'function') throw new Error(`${fn} is not exported`);

        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
          ok: false,
          status: 422,
          json: vi.fn().mockResolvedValue({ message: 'Subscriber MEM123 Jane Doe not found', code: 'MEM123' }),
        }));
        await svc[fn](eligibilityRequest, 1);

        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('socket closed sending MEM123 for Jane Doe')));
        await svc[fn](eligibilityRequest, 1);

        expect(logSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
        for (const call of logSpy.mock.calls) {
          expect(Object.keys(call[1] as object).sort()).toEqual(['code', 'status', 'summary']);
        }
        expect(consoleSpy).not.toHaveBeenCalled();
        const everything = JSON.stringify(logSpy.mock.calls);
        expect(everything).not.toContain('MEM123');
        expect(everything).not.toContain('Jane');
      });
    }
  });

  describe('safeErrorFields', () => {
    it('reads a status and a listed code and nothing else', async () => {
      const { safeErrorFields } = await import('../utils/safeErrorFields');
      expect(safeErrorFields({ message: { memberId: 'MEM123' }, code: ['x'] }, 422)).toEqual({ status: 422, code: 'unlisted' });
      expect(safeErrorFields({ code: 'MEM123', name: 'Jane Doe', status: 'MEM123' })).toEqual({ status: undefined, code: 'unlisted' });
      expect(safeErrorFields({ name: 'RateLimitError', status: 429, message: 'x' })).toEqual({ status: 429, code: 'RateLimitError' });
      expect(safeErrorFields('MEM123')).toEqual({ status: undefined, code: 'unlisted' });
      expect(safeErrorFields(null)).toEqual({ status: undefined, code: 'unlisted' });
      expect(safeErrorFields({ status: 99999 })).toEqual({ status: undefined, code: 'unlisted' });
    });
  });

  describe('checkClaimStatus', () => {
    const statusRequest = {
      claimId: 'CLM001',
      payer: { id: '60054' },
      provider: { npi: '1234567890' },
      subscriber: {
        memberId: 'MEM123',
        firstName: 'Jane',
        lastName: 'Doe',
        dateOfBirth: '1990-05-15',
      },
      dateOfService: '2026-03-01',
    };

    it('returns paid status with payment details', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({
          claimStatus: {
            statusCategoryCode: 'F1',
            paidAmount: 120.00,
            paidDate: '2026-03-15',
            checkNumber: 'CHK9999',
          },
        }),
      }));

      const { checkClaimStatus } = await import('../services/stediService');
      const result = await checkClaimStatus(statusRequest);

      expect(result.status).toBe('paid');
      expect(result.paidAmount).toBe(120.00);
      expect(result.checkNumber).toBe('CHK9999');
    });

    it('returns denied status with denial reason', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({
          claimStatus: {
            statusCategoryCode: 'D0',
            denialReason: 'Not medically necessary',
          },
        }),
      }));

      const { checkClaimStatus } = await import('../services/stediService');
      const result = await checkClaimStatus(statusRequest);

      // After Phase 1 of the Stedi remediation plan, the internal status
      // bucket distinguishes 'finalized_denied' from the coarse 'denied' the
      // claims table sees. The bucket is what stediService returns; the
      // mapping to claim.status happens downstream.
      expect(result.status).toBe('finalized_denied');
      expect(result.denialReason).toBe('Not medically necessary');
    });
  });

  describe('missing API key', () => {
    it('throws error when calling API without STEDI_API_KEY', async () => {
      delete process.env.STEDI_API_KEY;
      vi.stubGlobal('fetch', vi.fn());

      const { checkEligibility } = await import('../services/stediService');
      const result = await checkEligibility({
        subscriber: { memberId: 'X', firstName: 'A', lastName: 'B', dateOfBirth: '2000-01-01' },
        provider: { npi: '111' },
        payer: { id: '222' },
      });

      // Should fail with an error about missing API key
      expect(result.status).toBe('unknown');
      expect(result.errors![0]).toContain('STEDI_API_KEY');
    });
  });

  // Phase 4 — STC audit helpers used by the pre-appointment eligibility cron
  // and consumed in the BenefitsVerificationCard UI banner.
  describe('extractReturnedStcsFromRawStediResponse', () => {
    it('returns empty array for null/undefined/empty input', async () => {
      const { extractReturnedStcsFromRawStediResponse } = await import('../services/stediService');
      expect(extractReturnedStcsFromRawStediResponse(null)).toEqual([]);
      expect(extractReturnedStcsFromRawStediResponse(undefined)).toEqual([]);
      expect(extractReturnedStcsFromRawStediResponse({})).toEqual([]);
    });

    it('extracts + dedupes STCs from benefitsInformation[].serviceTypeCodes', async () => {
      const { extractReturnedStcsFromRawStediResponse } = await import('../services/stediService');
      const raw = {
        benefitsInformation: [
          { code: '1', serviceTypeCodes: ['30', 'AE'] },
          { code: '1', serviceTypeCodes: ['AE'] },
          { code: '6', serviceTypeCodes: ['AD'] },
        ],
      };
      const out = extractReturnedStcsFromRawStediResponse(raw).sort();
      expect(out).toEqual(['30', 'AD', 'AE']);
    });

    it('also picks up coverageDetails[].serviceType for the stediService parser path', async () => {
      const { extractReturnedStcsFromRawStediResponse } = await import('../services/stediService');
      const raw = {
        coverageDetails: [
          { serviceType: 'AE', coverage: 'active', inNetwork: true },
          { serviceType: '30', coverage: 'active', inNetwork: true },
        ],
      };
      expect(extractReturnedStcsFromRawStediResponse(raw).sort()).toEqual(['30', 'AE']);
    });
  });

  describe('resolveTaxonomyCode', () => {
    it('prefers explicit practice.taxonomyCode over specialty default', async () => {
      const { resolveTaxonomyCode } = await import('../services/stediService');
      expect(resolveTaxonomyCode({ taxonomyCode: '225XP0019X', specialty: 'OT' })).toBe('225XP0019X');
    });

    it('falls back to specialty-based default when taxonomyCode is null', async () => {
      const { resolveTaxonomyCode } = await import('../services/stediService');
      expect(resolveTaxonomyCode({ taxonomyCode: null, specialty: 'OT' })).toBe('225X00000X');
      expect(resolveTaxonomyCode({ taxonomyCode: null, specialty: 'PT' })).toBe('225100000X');
      expect(resolveTaxonomyCode({ taxonomyCode: null, specialty: 'ST' })).toBe('235Z00000X');
      expect(resolveTaxonomyCode({ taxonomyCode: null, specialty: 'MH' })).toBe('101YM0800X');
    });

    it('handles lowercase specialty input', async () => {
      const { resolveTaxonomyCode } = await import('../services/stediService');
      expect(resolveTaxonomyCode({ taxonomyCode: null, specialty: 'ot' })).toBe('225X00000X');
    });

    it('MIXED specialty keeps legacy default to preserve pre-Phase-6 behavior', async () => {
      const { resolveTaxonomyCode } = await import('../services/stediService');
      expect(resolveTaxonomyCode({ taxonomyCode: null, specialty: 'MIXED' })).toBe('101YM0800X');
    });

    it('falls back to legacy default when practice is null/undefined/empty', async () => {
      const { resolveTaxonomyCode } = await import('../services/stediService');
      expect(resolveTaxonomyCode(null)).toBe('101YM0800X');
      expect(resolveTaxonomyCode(undefined)).toBe('101YM0800X');
      expect(resolveTaxonomyCode({})).toBe('101YM0800X');
    });

    it('empty taxonomyCode string falls through to specialty default', async () => {
      const { resolveTaxonomyCode } = await import('../services/stediService');
      expect(resolveTaxonomyCode({ taxonomyCode: '', specialty: 'PT' })).toBe('225100000X');
    });

    // Slice 2 — per-therapist override wins over practice-level.
    it('user.taxonomyCode wins over practice.taxonomyCode', async () => {
      const { resolveTaxonomyCode } = await import('../services/stediService');
      expect(
        resolveTaxonomyCode(
          { taxonomyCode: '225X00000X', specialty: 'OT' },
          { taxonomyCode: '225100000X' } // PT therapist at an OT-set practice
        )
      ).toBe('225100000X');
    });

    it('user.taxonomyCode wins over specialty default when practice.taxonomyCode is null', async () => {
      const { resolveTaxonomyCode } = await import('../services/stediService');
      expect(
        resolveTaxonomyCode(
          { taxonomyCode: null, specialty: 'OT' },
          { taxonomyCode: '235Z00000X' } // SLP at OT practice
        )
      ).toBe('235Z00000X');
    });

    it('null user.taxonomyCode falls through to practice default', async () => {
      const { resolveTaxonomyCode } = await import('../services/stediService');
      expect(
        resolveTaxonomyCode(
          { taxonomyCode: '225X00000X', specialty: 'OT' },
          { taxonomyCode: null }
        )
      ).toBe('225X00000X');
    });

    it('undefined user still works (backward compatible single-arg call)', async () => {
      const { resolveTaxonomyCode } = await import('../services/stediService');
      expect(
        resolveTaxonomyCode({ taxonomyCode: null, specialty: 'PT' })
      ).toBe('225100000X');
    });
  });

  describe('isStcDowngrade', () => {
    it('returns false when only generic (30) was requested', async () => {
      const { isStcDowngrade } = await import('../services/stediService');
      expect(isStcDowngrade(['30'], [])).toBe(false);
      expect(isStcDowngrade(['30'], ['30'])).toBe(false);
    });

    it('returns true when therapy-specific asked but payer returned nothing', async () => {
      const { isStcDowngrade } = await import('../services/stediService');
      expect(isStcDowngrade(['AE', '30'], [])).toBe(true);
    });

    it('returns true when therapy-specific asked but payer answered only 30', async () => {
      const { isStcDowngrade } = await import('../services/stediService');
      expect(isStcDowngrade(['AE', '30'], ['30'])).toBe(true);
    });

    it('returns false when payer returned the specific STC we asked for', async () => {
      const { isStcDowngrade } = await import('../services/stediService');
      expect(isStcDowngrade(['AE', '30'], ['AE', '30'])).toBe(false);
      expect(isStcDowngrade(['AD'], ['AD'])).toBe(false);
    });
  });
});
