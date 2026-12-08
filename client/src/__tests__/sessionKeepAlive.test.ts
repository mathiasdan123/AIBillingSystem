import { describe, it, expect, vi, beforeEach } from 'vitest';
import { pingSession, resetKeepAliveForTests, KEEP_ALIVE_INTERVAL_MS } from '@/lib/sessionKeepAlive';
import { readFileSync } from 'fs';
import { resolve } from 'path';

describe('sessionKeepAlive', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    resetKeepAliveForTests();
  });

  it('pings /api/auth/user with credentials', () => {
    pingSession(false, 1_000_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/auth/user');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ credentials: 'include' });
  });

  it('is throttled to one ping per interval', () => {
    pingSession(false, 1_000_000);
    pingSession(false, 1_000_000 + KEEP_ALIVE_INTERVAL_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    pingSession(false, 1_000_000 + KEEP_ALIVE_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('force bypasses the throttle', () => {
    pingSession(false, 1_000_000);
    pingSession(true, 1_000_001);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('ignores a failed ping', () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    expect(() => pingSession(true)).not.toThrow();
  });

  it('the idle hook pings on activity and on Stay Logged In', () => {
    const text = readFileSync(resolve(__dirname, '../hooks/useIdleTimeout.ts'), 'utf8');
    expect(text).toMatch(/pingSession\(true\);\s*resetTimer\(\)/);
    expect(text).toMatch(/if \(!showWarning\) \{\s*pingSession\(\);/);
  });
});
