import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { signZoomSessionToken, isZoomConfigured, zoomPhiGate } from '../services/zoomVideoService';

const env = { ZOOM_VIDEO_SDK_KEY: 'test-key', ZOOM_VIDEO_SDK_SECRET: 'test-secret' } as any;
const decode = (t: string) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString());
const now = new Date('2026-12-14T15:00:00Z');

describe('signZoomSessionToken', () => {
  it('signs HS256 with the secret and names exactly one session and role', () => {
    const { token } = signZoomSessionToken({ sessionName: 'session-abc', role: 'host', userKey: 'u-1', now, env });
    const [h, b, sig] = token.split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'HS256', typ: 'JWT' });
    expect(sig).toBe(createHmac('sha256', 'test-secret').update(`${h}.${b}`).digest('base64url'));
    expect(decode(token)).toMatchObject({ app_key: 'test-key', tpc: 'session-abc', role_type: 1, version: 1, user_key: 'u-1' });
    expect(signZoomSessionToken({ sessionName: 's', role: 'participant', userKey: 'f', now, env }).token)
      .not.toBe(token);
    expect(decode(signZoomSessionToken({ sessionName: 's', role: 'participant', userKey: 'f', now, env }).token).role_type).toBe(0);
  });

  it('never carries the secret or any cloud-recording claim', () => {
    const { token } = signZoomSessionToken({ sessionName: 's', role: 'host', userKey: 'u', now, env });
    const payload = decode(token);
    expect(token).not.toContain('test-secret');
    expect(JSON.stringify(payload)).not.toMatch(/cloud_recording/);
  });

  it('clamps the lifetime into Zoom\'s allowed range', () => {
    const life = (ttl: number) => {
      const p = decode(signZoomSessionToken({ sessionName: 's', role: 'host', userKey: 'u', ttlSeconds: ttl, now, env }).token);
      return p.exp - p.iat;
    };
    expect(life(60)).toBe(1800);
    expect(life(3600)).toBe(3600);
    expect(life(10 * 24 * 3600)).toBe(4 * 3600);
  });

  it('refuses without credentials', () => {
    expect(() => signZoomSessionToken({ sessionName: 's', role: 'host', userKey: 'u', env: {} as any })).toThrow();
    expect(isZoomConfigured({} as any)).toBe(false);
    expect(isZoomConfigured(env)).toBe(true);
  });
});

describe('zoomPhiGate (no BAA yet)', () => {
  it('blocks real practices in production until the BAA is confirmed', () => {
    expect(zoomPhiGate({ isDemo: false }, { NODE_ENV: 'production' } as any)).toMatch(/business associate/);
    expect(zoomPhiGate({ isDemo: false }, { NODE_ENV: 'production', ZOOM_BAA_CONFIRMED: 'true' } as any)).toBeNull();
  });
  it('allows the demo practice and non-production', () => {
    expect(zoomPhiGate({ isDemo: true }, { NODE_ENV: 'production' } as any)).toBeNull();
    expect(zoomPhiGate({ isDemo: false }, { NODE_ENV: 'development' } as any)).toBeNull();
  });
});
