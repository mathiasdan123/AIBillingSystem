/**
 * Self-service sign-up switch.
 *
 * Two public endpoints create an account without an existing practice
 * inviting the person: POST /api/auth/signup (new practice plus its first
 * admin) and POST /api/auth/register when no invite token is supplied.
 * Both are OFF unless the environment explicitly enables them. When off,
 * they answer 403 with code SELF_SIGNUP_DISABLED and create nothing.
 *
 * Not affected: signing in, password reset, email verification, MFA, and
 * registration through an invite sent by an existing practice.
 *
 * Enable: set SELF_SIGNUP_ENABLED=true on the task definition (or in .env
 * for local development). Any other value, or no value, keeps self-service
 * sign-up off. Read at request time, like DEMO_LOGIN_ENABLED.
 */
export const SELF_SIGNUP_ENV_VAR = 'SELF_SIGNUP_ENABLED';

export const SELF_SIGNUP_DISABLED_CODE = 'SELF_SIGNUP_DISABLED';

export const SELF_SIGNUP_DISABLED_MESSAGE =
  'New account sign-up is not available right now. Please contact us to get started.';

export function isSelfSignupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env[SELF_SIGNUP_ENV_VAR] ?? '').trim().toLowerCase() === 'true';
}
