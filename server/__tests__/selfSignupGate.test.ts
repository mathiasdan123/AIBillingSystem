import { describe, it, expect } from 'vitest';
import {
  SELF_SIGNUP_ENV_VAR,
  SELF_SIGNUP_DISABLED_CODE,
  isSelfSignupEnabled,
} from '../services/selfSignupGate';

describe('isSelfSignupEnabled', () => {
  it('is SELF_SIGNUP_ENABLED, exactly "true" (case-insensitive, trimmed); default off', () => {
    expect(SELF_SIGNUP_ENV_VAR).toBe('SELF_SIGNUP_ENABLED');
    expect(SELF_SIGNUP_DISABLED_CODE).toBe('SELF_SIGNUP_DISABLED');
    expect(isSelfSignupEnabled({})).toBe(false);
    expect(isSelfSignupEnabled({ SELF_SIGNUP_ENABLED: 'true' })).toBe(true);
    expect(isSelfSignupEnabled({ SELF_SIGNUP_ENABLED: ' TRUE ' })).toBe(true);
    expect(isSelfSignupEnabled({ SELF_SIGNUP_ENABLED: 'false' })).toBe(false);
    expect(isSelfSignupEnabled({ SELF_SIGNUP_ENABLED: '1' })).toBe(false);
    expect(isSelfSignupEnabled({ SELF_SIGNUP_ENABLED: 'yes' })).toBe(false);
    expect(isSelfSignupEnabled({ SELF_SIGNUP_ENABLED: '' })).toBe(false);
  });

  it('reads the process environment at call time', () => {
    const before = process.env.SELF_SIGNUP_ENABLED;
    try {
      delete process.env.SELF_SIGNUP_ENABLED;
      expect(isSelfSignupEnabled()).toBe(false);
      process.env.SELF_SIGNUP_ENABLED = 'true';
      expect(isSelfSignupEnabled()).toBe(true);
    } finally {
      if (before === undefined) delete process.env.SELF_SIGNUP_ENABLED;
      else process.env.SELF_SIGNUP_ENABLED = before;
    }
  });
});
