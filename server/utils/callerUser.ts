/**
 * The signed-in user's id. A real session carries it at `req.user.claims.sub`;
 * `req.user.id` is never set, so reading that gave undefined for everyone.
 * Returns null when there is no signed-in user.
 */
export function callerUserId(req: any): string | null {
  const sub = req?.user?.claims?.sub;
  return typeof sub === 'string' && sub !== '' ? sub : null;
}
