import { describe, it, expect, vi } from 'vitest';

vi.mock('../storage', () => ({ storage: {} }));
vi.mock('../routes/localAuth', () => ({ default: {} }));
import { getSessionTtlMs, PRODUCTION_SESSION_TTL_MS, DEVELOPMENT_SESSION_TTL_MS } from '../replitAuth';

describe('session lifetime', () => {
  it('is 30 minutes in production', () => {
    expect(PRODUCTION_SESSION_TTL_MS).toBe(30 * 60 * 1000);
    expect(getSessionTtlMs(true)).toBe(30 * 60 * 1000);
  });
  it('stays one week in development', () => {
    expect(getSessionTtlMs(false)).toBe(DEVELOPMENT_SESSION_TTL_MS);
    expect(DEVELOPMENT_SESSION_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });
});
