/**
 * A user (therapist, provider) named in a request, looked up only within the
 * caller's practice. A missing id, an id that is not text, and a user of
 * another practice all give the same answer (undefined), so a route can answer
 * them identically.
 */
export async function userInPractice(userId: unknown, practiceId: number) {
  if (typeof userId !== 'string' || userId.trim() === '') return undefined;
  const { storage } = await import('../storage');
  const user = await storage.getUser(userId);
  return user && user.practiceId === practiceId ? user : undefined;
}
