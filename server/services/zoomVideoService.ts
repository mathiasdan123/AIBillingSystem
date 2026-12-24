/**
 * Zoom Video SDK session tokens.
 *
 * The SDK key and secret are server-side secrets (ZOOM_VIDEO_SDK_KEY,
 * ZOOM_VIDEO_SDK_SECRET) and never leave this process. The browser receives
 * only a short-lived signed token that admits one person, with one role, to
 * one named session.
 *
 * Cloud recording stays OFF: the token never carries `cloud_recording_option`,
 * `cloud_recording_election` or `cloud_recording_transcript_option`, and the
 * visit page does not render Zoom's recording control. A test pins the first.
 *
 * No BAA is signed with Zoom yet. Until ZOOM_BAA_CONFIRMED=true, tokens are
 * issued only for the isolated demo practice or outside production, so
 * only test data can reach Zoom. See zoomPhiGate().
 */
import { createHmac } from 'node:crypto';

export const ZOOM_KEY_ENV = 'ZOOM_VIDEO_SDK_KEY';
export const ZOOM_SECRET_ENV = 'ZOOM_VIDEO_SDK_SECRET';
export const ZOOM_BAA_ENV = 'ZOOM_BAA_CONFIRMED';

/** Zoom rejects tokens living under 30 minutes (and over 48 hours). */
const MIN_TTL_SECONDS = 1800;
const MAX_TTL_SECONDS = 4 * 3600;

export type ZoomRole = 'host' | 'participant';

export function isZoomConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!(env[ZOOM_KEY_ENV]?.trim() && env[ZOOM_SECRET_ENV]?.trim());
}

/**
 * Real patient data may reach Zoom only with a signed BAA. Returns a reason
 * string when this request must be refused, null when it may proceed.
 */
export function zoomPhiGate(
  practice: { isDemo?: boolean | null } | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (practice?.isDemo) return null;
  if (env.NODE_ENV !== 'production') return null;
  if (env[ZOOM_BAA_ENV] === 'true') return null;
  return 'Video visits are not enabled for real patients yet: no business associate agreement is in place with the video provider.';
}

const b64url = (v: Buffer | string) =>
  Buffer.from(v).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

export interface ZoomTokenInput {
  /** Zoom session name (`tpc`). Unique per visit; Zoom lower-cases it. */
  sessionName: string;
  role: ZoomRole;
  /** Opaque id for Zoom's usage reports. Never a name or other PHI. Max 36 chars. */
  userKey: string;
  /** Wanted lifetime; clamped to Zoom's allowed range. */
  ttlSeconds?: number;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}

export interface ZoomToken {
  token: string;
  sessionName: string;
  expiresAt: Date;
}

export function signZoomSessionToken(input: ZoomTokenInput): ZoomToken {
  const env = input.env ?? process.env;
  const key = env[ZOOM_KEY_ENV]?.trim();
  const secret = env[ZOOM_SECRET_ENV]?.trim();
  if (!key || !secret) throw new Error('Zoom Video SDK is not configured');
  if (!input.sessionName || input.sessionName.length > 200) throw new Error('Invalid Zoom session name');

  const nowSec = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const ttl = Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, Math.floor(input.ttlSeconds ?? MIN_TTL_SECONDS)));
  const iat = nowSec - 30; // tolerate small clock skew, as Zoom's own sample does
  const exp = iat + ttl;

  const payload = {
    app_key: key,
    tpc: input.sessionName,
    role_type: input.role === 'host' ? 1 : 0,
    version: 1,
    iat,
    exp,
    user_key: input.userKey.slice(0, 36),
    // Deliberately no cloud_recording_* claims.
  };
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(createHmac('sha256', secret).update(`${head}.${body}`).digest());
  return { token: `${head}.${body}.${sig}`, sessionName: input.sessionName, expiresAt: new Date(exp * 1000) };
}
