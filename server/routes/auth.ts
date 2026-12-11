/**
 * Authentication and User Management Routes
 *
 * Handles:
 * - /api/auth/user - Get current user
 * - /api/users/* - User management (admin only)
 * - /api/mfa/* - Multi-factor authentication
 * - /api/setup/make-admin - Initial admin setup
 * - /api/invites/* - User invitations (admin only)
 * - /api/therapists/* - Therapist management
 * - /api/demo-login - Demo account login (creates user if needed)
 * - /api/dev-user - Dev user stub (development + ENABLE_DEV_USER=true only)
 */

import { Router, type Response, type NextFunction } from 'express';
import * as crypto from 'crypto';
import { storage } from '../storage';
import { isAuthenticated } from '../replitAuth';
import { getAuthorizedPracticeId } from '../utils/practiceScope';
import { looksLikeEmail } from '../utils/emailFormat';
import { setMfaVerified, clearMfaVerification, isMfaSessionValid, MFA_PROTECTED_ROUTES, MFA_CONFIG } from '../middleware/mfa-required';
import { authLimiter, mfaChallengeLimiter } from '../middleware/rate-limiter';
import logger from '../services/logger';
import { isDemoLoginEnabled } from '../services/demoLoginGate';
import { DEMO_ACCOUNTS } from '../services/demoAccounts';
import { isDemoEnvironment } from '../services/demoEnvironment';
import { demoAccountBaselineRole } from '../services/demoAccounts';
import { demoKeptAccountTargetGuard, isKeptAccountInDemo, mintDemoSessionMark, verifyDemoKeptSession } from '../services/demoKeptSession';
import { isPlatformAdminEmail } from '../services/platformAdmin';

const router = Router();

// Middleware to check if user has admin role
const isAdmin = async (req: any, res: Response, next: NextFunction) => {
  try {
    if (!req.user?.claims?.sub) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const user = await storage.getUser(req.user.claims.sub);
    if (!user || user.role !== 'admin') {
      return res.status(403).json({ message: "Access denied. Admin role required." });
    }

    next();
  } catch (error) {
    logger.error("Error checking user role", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: "Failed to verify permissions" });
  }
};

// ==================== AUTH ROUTES ====================

// Get current user
router.get('/auth/user', isAuthenticated, async (req: any, res) => {
  try {
    const userId = req.user.claims.sub;
    const user = await storage.getUser(userId);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }
    // Include mfaRequired flag: true if MFA is not yet set up (all roles must set up MFA)
    let mfaRequired = !user.mfaEnabled;
    // Distinct from mfaRequired: MFA is enabled on the account, but THIS session
    // hasn't passed a challenge (fresh login, or the 15-min window lapsed).
    // The server-side mfaRequired middleware already enforces this on every PHI
    // route (403 MFA_VERIFICATION_REQUIRED) — without this flag the client had
    // no way to know to route the user to /mfa-challenge, so every PHI query
    // just 403'd repeatedly and got misreported as "session expired" in a loop.
    let mfaChallengeRequired = user.mfaEnabled && !isMfaSessionValid(req.session, userId);
    // Dedicated demo environment only: a demo sign-in account whose session
    // was issued by the gated demo sign-in and is still usable (see
    // services/demoKeptSession.ts) has no second factor to set up or pass.
    // Any other session, and every other account, gets the answer above.
    if (isKeptAccountInDemo(user.email) && (await verifyDemoKeptSession(req, user)).ok) {
      mfaRequired = false;
      mfaChallengeRequired = false;
    }
    // SECURITY: never spread the raw user row into the response. It carries
    // passwordHash, mfaSecret (a TOTP seed - see the mfaSecret-is-plaintext
    // finding logged separately), mfaBackupCodes, and password/email
    // verification tokens. This endpoint is polled on every authenticated
    // page load, so a spread here shipped all of that to the browser on
    // every single request. Return an explicit allowlist instead - add a
    // field here deliberately, never by widening the spread back out.
    res.json({
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      profileImageUrl: user.profileImageUrl,
      role: user.role,
      practiceId: user.practiceId,
      isPlatformAdmin: isPlatformAdminEmail(user.email),
      mfaRequired,
      mfaChallengeRequired,
    });
  } catch (error) {
    logger.error("Error fetching user", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: "Failed to fetch user" });
  }
});

// ==================== USER MANAGEMENT (Admin Only) ====================

// Users of the caller's practice. Tenant-scoped (2026-11-19): this listed
// every user on the platform to any practice admin, demo visitors included.
router.get('/users', isAuthenticated, isAdmin, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const users = await storage.getUsersByPractice(practiceId);
    const safeUsers = users.map(u => ({
      id: u.id,
      email: u.email,
      firstName: u.firstName,
      lastName: u.lastName,
      role: u.role,
      createdAt: u.createdAt
    }));
    res.json(safeUsers);
  } catch (error) {
    logger.error("Error fetching users", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: "Failed to fetch users" });
  }
});

// Update user role
// Demo environment only: a demo sign-in account's role and second factor
// are fixed (a pass-through everywhere else).
router.use('/users/:id', demoKeptAccountTargetGuard);

router.patch('/users/:id/role', isAuthenticated, isAdmin, async (req: any, res) => {
  try {
    const { id } = req.params;
    const { role } = req.body;

    if (!['therapist', 'admin', 'billing'].includes(role)) {
      return res.status(400).json({ message: "Invalid role. Must be 'therapist', 'admin', or 'billing'" });
    }

    const currentUserId = req.user?.claims?.sub;
    if (id === currentUserId && role !== 'admin') {
      return res.status(400).json({ message: "You cannot remove your own admin role" });
    }

    // Tenant check (2026-11-19): user ids are guessable and this changed the
    // role of whatever id it was given. Same practice only; 404 so an id in
    // another practice is not confirmed to exist.
    const practiceId = getAuthorizedPracticeId(req);
    const target = await storage.getUser(id);
    if (!target || !target.practiceId || target.practiceId !== practiceId) {
      if (target) {
        logger.warn('Cross-practice role change blocked', {
          adminId: currentUserId,
          targetUserId: id,
          adminPracticeId: practiceId,
          targetPracticeId: target.practiceId,
        });
      }
      return res.status(404).json({ message: "User not found" });
    }

    const updatedUser = await storage.updateUserRole(id, role);
    if (!updatedUser) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({
      id: updatedUser.id,
      email: updatedUser.email,
      firstName: updatedUser.firstName,
      lastName: updatedUser.lastName,
      role: updatedUser.role
    });
  } catch (error) {
    logger.error("Error updating user role", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: "Failed to update user role" });
  }
});

/**
 * Admin account recovery: clear another user's second factor.
 *
 * This is the path the MFA_DISABLE_FORBIDDEN message ("Contact an
 * administrator for account recovery") tells locked-out users to ask for.
 * Until this existed there was nothing behind that message: /mfa/disable only
 * ever operates on req.user.claims.sub, so an admin invoking it would drop
 * their OWN factor and leave the stuck user exactly as stuck.
 *
 * This does not leave the target unprotected — it clears mfaEnabled, so
 * mfaSetupRequired blocks them from every PHI route with MFA_SETUP_REQUIRED
 * until they re-enroll. It hands back an enrollment prompt, not access.
 *
 * Guards, in order: admin role, a *fresh* MFA session for the acting admin
 * (so a hijacked-but-unverified admin session can't strip factors), same
 * practice only, and no self-service.
 */
router.post('/users/:id/mfa/reset', isAuthenticated, isAdmin, async (req: any, res) => {
  try {
    const { id } = req.params;
    const adminId = req.user?.claims?.sub;

    // Resetting a second factor is itself a privileged act — require the admin
    // to have passed MFA recently, not merely to hold a session cookie.
    if (!isMfaSessionValid(req.session, adminId)) {
      return res.status(403).json({
        message: 'Re-verify your own MFA before resetting another user\'s.',
        code: 'MFA_REVERIFICATION_REQUIRED',
      });
    }

    if (id === adminId) {
      return res.status(400).json({
        message: 'Use /api/mfa/disable to reset your own MFA.',
        code: 'MFA_RESET_SELF',
      });
    }

    const [admin, targetUser] = await Promise.all([
      storage.getUser(adminId),
      storage.getUser(id),
    ]);

    if (!targetUser) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Practice-scoped: an admin recovers accounts in their own practice only.
    // Both sides must be a real practice — two null practiceIds are not a match.
    if (!admin?.practiceId || !targetUser.practiceId || admin.practiceId !== targetUser.practiceId) {
      logger.warn('Cross-practice MFA reset blocked', {
        adminId,
        targetUserId: id,
        adminPracticeId: admin?.practiceId,
        targetPracticeId: targetUser.practiceId,
      });
      return res.status(403).json({ message: 'User not found' });
    }

    await storage.updateUserMfa(id, {
      mfaEnabled: false,
      mfaSecret: null,
      mfaBackupCodes: null,
    });

    logger.warn('MFA reset by admin for account recovery', {
      adminId,
      targetUserId: id,
      practiceId: targetUser.practiceId,
    });

    await storage.createAuditLog({
      eventCategory: 'admin',
      eventType: 'mfa_reset',
      resourceType: 'user',
      resourceId: id,
      userId: adminId,
      practiceId: targetUser.practiceId,
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
      details: {
        targetEmail: targetUser.email,
        reason: req.body?.reason ?? null,
      },
      success: true,
    });

    res.json({
      message: 'MFA reset. The user must re-enroll at next sign-in before accessing patient data.',
      userId: id,
      email: targetUser.email,
    });
  } catch (error) {
    logger.error('Error resetting user MFA', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to reset MFA' });
  }
});

// ==================== INITIAL SETUP ====================

// Make current user admin (for initial setup only)
router.post('/setup/make-admin', isAuthenticated, async (req: any, res) => {
  try {
    const userId = req.user?.claims?.sub;
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    // Role-gating audit F16: this endpoint exists for TRUE bootstrap only —
    // the very first user of a fresh install promoting themselves. It must
    // refuse the moment any admin exists anywhere (global check), and —
    // defense in depth should the global check ever be relaxed for
    // multi-tenant installs — the moment the caller's own practice already
    // has an admin.
    const caller = await storage.getUser(userId);
    const allUsers = await storage.getAllUsers();
    const existingAdmin = allUsers.find(u => u.role === 'admin');

    if (existingAdmin) {
      return res.status(400).json({
        message: "An admin already exists. Use the User Management settings to change roles."
      });
    }

    const practiceAdmin = caller?.practiceId
      ? allUsers.find(u => u.role === 'admin' && u.practiceId === caller.practiceId)
      : undefined;
    if (practiceAdmin) {
      return res.status(400).json({
        message: "An admin already exists. Use the User Management settings to change roles."
      });
    }

    const updatedUser = await storage.updateUserRole(userId, 'admin');
    // Loud by design: self-promotion to admin is a bootstrap-only event, and
    // any occurrence outside first-run setup is a security signal.
    logger.warn('SECURITY: /api/setup/make-admin used — user self-promoted to admin (bootstrap)', {
      userId,
      email: updatedUser?.email,
      practiceId: caller?.practiceId ?? null,
      ip: req.ip,
    });
    res.json({
      message: "You are now an admin!",
      user: {
        id: updatedUser?.id,
        email: updatedUser?.email,
        role: updatedUser?.role
      }
    });
  } catch (error) {
    logger.error("Error in setup", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: "Failed to complete setup" });
  }
});

// ==================== MFA ENDPOINTS ====================

router.post('/mfa/setup', authLimiter, isAuthenticated, async (req: any, res) => {
  try {
    const { generateSecret, hashBackupCode } = await import('../services/mfaService');
    const userId = req.user.claims.sub;
    const user = await storage.getUser(userId);
    // Re-enrollment hijack guard: if MFA is already enabled, refuse to overwrite the
    // existing secret/backup codes from this session. Re-enrolling requires disabling
    // first (admin-gated), so a hijacked session can't silently re-issue the 2nd factor.
    if (user?.mfaEnabled) {
      return res.status(409).json({
        message: 'MFA is already enabled. Disable it first before re-enrolling.',
        code: 'MFA_ALREADY_ENABLED',
      });
    }
    const result = generateSecret(user?.email || 'user');
    // Persist the HASHED backup codes now so they can actually be redeemed later.
    // The raw codes are returned to the user once here and never stored in the clear.
    await storage.updateUserMfa(userId, {
      mfaSecret: result.secret,
      mfaBackupCodes: result.backupCodes.map(hashBackupCode),
    });
    res.json({ uri: result.uri, backupCodes: result.backupCodes });
  } catch (error) {
    res.status(500).json({ message: 'MFA setup failed' });
  }
});

router.post('/mfa/verify', authLimiter, isAuthenticated, async (req: any, res) => {
  try {
    const { verifyToken } = await import('../services/mfaService');
    const userId = req.user.claims.sub;
    const user = await storage.getUser(userId);
    if (!user?.mfaSecret) return res.status(400).json({ message: 'MFA not set up' });
    const secret = typeof user.mfaSecret === 'string' ? user.mfaSecret : (user.mfaSecret as any).secret || user.mfaSecret;
    if (!verifyToken(secret as string, req.body.token)) {
      return res.status(400).json({ message: 'Invalid token' });
    }
    await storage.updateUserMfa(userId, { mfaEnabled: true });
    setMfaVerified(req.session, userId);
    logger.info('MFA enabled and verified for user', { userId });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ message: 'MFA verification failed' });
  }
});

/**
 * Self-service MFA disable (admins only).
 *
 * Re-authentication is required (therapybill-qa #2): the caller must present
 * either their password or a current authenticator code in the body. Holding
 * a session cookie is not enough. Without this, a hijacked admin session could
 * strip the account's second factor with one POST and then enrol a factor the
 * attacker controls; /users/:id/mfa/reset already treats touching a second
 * factor as a privileged act, and this route now does too.
 *
 * Either credential is accepted because SSO-provisioned accounts have no
 * password hash; for them the authenticator code is the only option. A failed
 * attempt is audited and the response does not say which credential was
 * checked. authLimiter bounds guessing at the same rate as login.
 */
router.post('/mfa/disable', authLimiter, isAuthenticated, async (req: any, res) => {
  try {
    const userId = req.user.claims.sub;
    // MFA is mandatory for HIPAA compliance - only admins can disable for account recovery
    const currentUser = await storage.getUser(userId);
    if (currentUser?.role !== 'admin') {
      return res.status(403).json({
        message: 'MFA is mandatory for HIPAA compliance and cannot be disabled. Contact an administrator for account recovery.',
        code: 'MFA_DISABLE_FORBIDDEN'
      });
    }

    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (!password && !token) {
      return res.status(401).json({
        message: 'Re-enter your password or a current authenticator code to disable MFA.',
        code: 'MFA_REAUTH_REQUIRED',
      });
    }

    let reauthMethod: 'password' | 'totp' | null = null;
    if (token) {
      const { verifyToken } = await import('../services/mfaService');
      const rawSecret = currentUser.mfaSecret;
      const secret = typeof rawSecret === 'string' ? rawSecret : (rawSecret as any)?.secret;
      if (secret && verifyToken(secret as string, token)) reauthMethod = 'totp';
    }
    if (!reauthMethod && password) {
      const { verifyPassword } = await import('../services/passwordService');
      if (currentUser.passwordHash && (await verifyPassword(password, currentUser.passwordHash))) {
        reauthMethod = 'password';
      }
    }

    if (!reauthMethod) {
      logger.warn('MFA self-disable refused: re-authentication failed', {
        userId,
        attempted: token ? 'totp' : 'password',
      });
      await storage.createAuditLog({
        eventCategory: 'admin',
        eventType: 'mfa_disable_self',
        resourceType: 'user',
        resourceId: userId,
        userId,
        practiceId: currentUser.practiceId,
        ipAddress: req.ip,
        userAgent: req.get('user-agent'),
        details: { attempted: token ? 'totp' : 'password' },
        success: false,
      });
      return res.status(401).json({
        message: 'Re-authentication failed. Check your password or authenticator code and try again.',
        code: 'MFA_REAUTH_FAILED',
      });
    }

    await storage.updateUserMfa(userId, { mfaEnabled: false, mfaSecret: null, mfaBackupCodes: null });
    clearMfaVerification(req.session);
    logger.warn('MFA disabled by admin for own account', { userId, reauthMethod });
    await storage.createAuditLog({
      eventCategory: 'admin',
      eventType: 'mfa_disable_self',
      resourceType: 'user',
      resourceId: userId,
      userId,
      practiceId: currentUser.practiceId,
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
      details: { reauthMethod },
      success: true,
    });
    res.json({ success: true });
  } catch (error) {
    logger.error('MFA disable error', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to disable MFA' });
  }
});

// Rate limited to prevent brute force attacks on MFA codes. Uses its own
// per-account limiter rather than authLimiter — see mfaChallengeLimiter.
router.post('/mfa/challenge', mfaChallengeLimiter, isAuthenticated, async (req: any, res) => {
  try {
    const { verifyToken, verifyBackupCode, hashBackupCode } = await import('../services/mfaService');
    const userId = req.user?.claims?.sub;
    const { token, backupCode } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const user = await storage.getUser(userId);
    if (!user?.mfaEnabled || !user?.mfaSecret) {
      return res.status(400).json({ message: 'MFA not enabled' });
    }
    const secret = typeof user.mfaSecret === 'string' ? user.mfaSecret : (user.mfaSecret as any).secret || user.mfaSecret;
    if (token) {
      if (!verifyToken(secret as string, token)) {
        logger.warn('MFA challenge failed: Invalid token', { userId });
        return res.status(400).json({ message: 'Invalid token' });
      }
    } else if (backupCode) {
      const codes = (user.mfaBackupCodes as string[]) || [];
      if (!verifyBackupCode(backupCode, codes)) {
        logger.warn('MFA challenge failed: Invalid backup code', { userId });
        return res.status(400).json({ message: 'Invalid backup code' });
      }
      // Backup codes are single-use: consume the redeemed code so it can't be replayed.
      const usedHash = hashBackupCode(backupCode);
      const remaining = codes.filter((c) => c !== usedHash);
      await storage.updateUserMfa(userId, { mfaBackupCodes: remaining });
      logger.info('MFA backup code redeemed and consumed', { userId, remaining: remaining.length });
    } else {
      return res.status(400).json({ message: 'Token or backup code required' });
    }

    setMfaVerified(req.session, userId);
    logger.info('MFA challenge completed successfully', {
      userId,
      method: token ? 'totp' : 'backup_code',
      sessionTimeout: MFA_CONFIG.sessionTimeoutMinutes + ' minutes'
    });

    res.json({
      success: true,
      sessionExpiresIn: MFA_CONFIG.sessionTimeout,
      sessionExpiresInMinutes: MFA_CONFIG.sessionTimeoutMinutes
    });
  } catch (error) {
    logger.error('MFA challenge error', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'MFA challenge failed' });
  }
});

// MFA status endpoint
router.get('/mfa/status', isAuthenticated, async (req: any, res) => {
  try {
    const { getMfaSessionTimeRemaining, isMfaSessionValid } = await import('../middleware/mfa-required');
    const userId = req.user?.claims?.sub;
    const user = await storage.getUser(userId);

    const sessionValid = isMfaSessionValid(req.session, userId);
    const timeRemaining = getMfaSessionTimeRemaining(req.session);

    res.json({
      mfaEnabled: user?.mfaEnabled || false,
      sessionValid,
      timeRemainingMs: timeRemaining,
      timeRemainingMinutes: Math.ceil(timeRemaining / 60000),
      protectedRoutes: MFA_PROTECTED_ROUTES,
      sessionTimeoutMinutes: MFA_CONFIG.sessionTimeoutMinutes
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to get MFA status' });
  }
});

// ==================== INVITES (Admin Only) ====================

router.post('/invites', isAuthenticated, isAdmin, async (req: any, res) => {
  try {
    // An invite is always created in the inviter's own practice. The clients
    // send their own practice id (the onboarding wizard may omit it); a
    // request that names any other practice is refused, for every caller.
    const { email, role } = req.body;
    const practiceId: number | null = req.userPracticeId ?? null;
    const invitedById = req.user?.claims?.sub;

    const named = req.body.practiceId;
    const namedPracticeId =
      typeof named === 'number' ? named
      : typeof named === 'string' && /^\d+$/.test(named.trim()) ? Number(named.trim())
      : NaN;
    if (named !== undefined && named !== null && namedPracticeId !== practiceId) {
      logger.warn('Invite refused: the request named a practice other than the inviter\'s own', {
        invitedById, practiceId,
      });
      return res.status(403).json({ message: "Invites can only be created for your own practice" });
    }

    logger.info("Creating invite for:", { email, role, practiceId, invitedById });

    if (!email) {
      return res.status(400).json({ message: "Email is required" });
    }

    if (!looksLikeEmail(email)) {
      return res.status(400).json({ message: "Please enter a valid email address" });
    }

    // Demo environment only: a demo sign-in account cannot be invited.
    if (isKeptAccountInDemo(email)) {
      return res.status(400).json({ message: "Please enter a valid email address" });
    }

    if (role && !['therapist', 'admin', 'billing'].includes(role)) {
      return res.status(400).json({ message: "Invalid role" });
    }

    if (!invitedById) {
      return res.status(400).json({ message: "Could not determine inviter ID" });
    }

    if (!practiceId) {
      return res.status(400).json({ message: "Practice ID is required for invites" });
    }

    const allUsers = await storage.getAllUsers();
    const existingUser = allUsers.find(u => u.email?.toLowerCase() === email.toLowerCase());
    if (existingUser) {
      return res.status(400).json({ message: "A user with this email already exists" });
    }

    const existingInvite = await storage.getInviteByEmail(email);
    if (existingInvite) {
      // A pending invite past its expiry is dead weight. `status` only flips to
      // 'expired' inside the accept route, which needs the invitee to click a
      // link that route then refuses — so nothing ever sweeps the row and it
      // stays 'pending' forever. Since getInviteByEmail matches on 'pending'
      // and there is no revoke or resend route anywhere, a lapsed invite used
      // to permanently block re-inviting that person. Supersede it instead.
      if (new Date() > existingInvite.expiresAt) {
        await storage.updateInviteStatus(existingInvite.id, 'expired');
        logger.info('Superseding an expired invite', {
          email,
          previousInviteId: existingInvite.id,
        });
      } else {
        return res.status(400).json({
          message:
            `${email} already has an active invite, valid until ` +
            `${new Date(existingInvite.expiresAt).toISOString().split('T')[0]}. ` +
            'Copy their existing link from the invite list rather than creating a second one.',
          code: 'invite_already_pending',
          expiresAt: existingInvite.expiresAt,
        });
      }
    }

    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    const inviteData = {
      email: email.trim(),
      role: role || 'therapist',
      practiceId,
      invitedById,
      token,
      expiresAt,
      status: 'pending',
    };

    const invite = await storage.createInvite(inviteData);

    res.json({
      message: "Invite created successfully",
      invite: {
        id: invite.id,
        email: invite.email,
        role: invite.role,
        token: invite.token,
        expiresAt: invite.expiresAt,
        inviteLink: `/invite/${invite.token}`
      }
    });
  } catch (error: any) {
    logger.error("Error creating invite", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: "Failed to create invite" });
  }
});

router.get('/invites', isAuthenticated, isAdmin, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const invites = await storage.getInvitesByPractice(practiceId);
    res.json(invites);
  } catch (error) {
    logger.error("Error fetching invites", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: "Failed to fetch invites" });
  }
});

router.get('/invites/:token', async (req, res) => {
  try {
    const { token } = req.params;
    const invite = await storage.getInviteByToken(token);

    if (!invite) {
      return res.status(404).json({ message: "Invite not found" });
    }

    if (invite.status === 'accepted') {
      return res.status(400).json({ message: "This invite has already been used" });
    }

    if (invite.status === 'expired' || new Date() > invite.expiresAt) {
      return res.status(400).json({ message: "This invite has expired" });
    }

    res.json({
      email: invite.email,
      role: invite.role,
      expiresAt: invite.expiresAt
    });
  } catch (error) {
    logger.error("Error fetching invite", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: "Failed to fetch invite" });
  }
});

router.post('/invites/:token/accept', isAuthenticated, async (req: any, res) => {
  try {
    const { token } = req.params;
    const userId = req.user?.claims?.sub;

    const invite = await storage.getInviteByToken(token);

    if (!invite) {
      return res.status(404).json({ message: "Invite not found" });
    }

    const user = await storage.getUser(userId);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    // An invite is for one person in one practice: it is accepted only by the
    // signed-in account it was addressed to, and only when that account
    // belongs to the invite's practice. Checked before anything about the
    // invite is reported or changed.
    const sameEmail =
      typeof user.email === 'string' && typeof invite.email === 'string' &&
      user.email.trim().toLowerCase() === invite.email.trim().toLowerCase();
    const samePractice = user.practiceId != null && user.practiceId === invite.practiceId;
    if (!sameEmail || !samePractice) {
      logger.warn('Invite acceptance refused: the invite was issued for a different account or practice', {
        userId, inviteId: invite.id, sameEmail, samePractice,
      });
      return res.status(403).json({ message: "This invite was issued for a different account" });
    }

    if (invite.status === 'accepted') {
      return res.status(400).json({ message: "This invite has already been used" });
    }

    if (new Date() > invite.expiresAt) {
      await storage.updateInviteStatus(invite.id, 'expired');
      return res.status(400).json({ message: "This invite has expired" });
    }

    await storage.updateUserRole(userId, invite.role || 'therapist');
    await storage.updateInviteStatus(invite.id, 'accepted', new Date());

    res.json({
      message: "Invite accepted successfully",
      role: invite.role
    });
  } catch (error) {
    logger.error("Error accepting invite", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: "Failed to accept invite" });
  }
});

// ==================== THERAPIST MANAGEMENT ====================

router.get('/therapists', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const therapists = await storage.getTherapistsByPractice(practiceId);

    const therapistData = therapists.map(t => ({
      id: t.id,
      email: t.email,
      firstName: t.firstName,
      lastName: t.lastName,
      credentials: t.credentials,
      licenseNumber: t.licenseNumber,
      licenseExpirationDate: (t as any).licenseExpirationDate ?? null,
      npiNumber: t.npiNumber,
      taxonomyCode: (t as any).taxonomyCode ?? null,
      hasSignature: !!t.digitalSignature,
      signatureUploadedAt: t.signatureUploadedAt,
      role: t.role,
      createdAt: t.createdAt
    }));

    res.json(therapistData);
  } catch (error) {
    logger.error("Error fetching therapists", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: "Failed to fetch therapists" });
  }
});

router.patch('/therapists/:id', isAuthenticated, async (req: any, res) => {
  try {
    const therapistId = req.params.id;
    const currentUserId = req.user?.claims?.sub;
    const userRole = req.userRole;

    if (therapistId !== currentUserId && userRole !== 'admin') {
      return res.status(403).json({ message: "Can only edit your own profile" });
    }

    // Role-gating audit F17: an admin may only edit therapists in their OWN
    // practice. Without this, any practice admin
    // could rewrite another practice's provider credentials/NPI/signature.
    if (therapistId !== currentUserId) {
      const target = await storage.getUser(therapistId);
      if (!target) {
        return res.status(404).json({ message: "Therapist not found" });
      }
      if (!req.userPracticeId || target.practiceId !== req.userPracticeId) {
        return res.status(403).json({ message: "Cannot edit a therapist in another practice" });
      }
    }

    const { credentials, licenseNumber, licenseExpirationDate, npiNumber, taxonomyCode, digitalSignature } = req.body;

    const updates: any = {};
    if (credentials !== undefined) updates.credentials = credentials;
    if (licenseNumber !== undefined) updates.licenseNumber = licenseNumber;
    if (licenseExpirationDate !== undefined) updates.licenseExpirationDate = licenseExpirationDate || null;
    if (npiNumber !== undefined) updates.npiNumber = npiNumber;
    if (taxonomyCode !== undefined) updates.taxonomyCode = taxonomyCode || null;
    if (digitalSignature !== undefined) {
      updates.digitalSignature = digitalSignature;
      updates.signatureUploadedAt = new Date();
    }

    const updatedUser = await storage.updateUser(therapistId, updates);
    if (!updatedUser) {
      return res.status(404).json({ message: "Therapist not found" });
    }

    res.json({
      id: updatedUser.id,
      email: updatedUser.email,
      firstName: updatedUser.firstName,
      lastName: updatedUser.lastName,
      credentials: updatedUser.credentials,
      licenseNumber: updatedUser.licenseNumber,
      licenseExpirationDate: (updatedUser as any).licenseExpirationDate ?? null,
      npiNumber: updatedUser.npiNumber,
      taxonomyCode: (updatedUser as any).taxonomyCode ?? null,
      hasSignature: !!updatedUser.digitalSignature,
      signatureUploadedAt: updatedUser.signatureUploadedAt
    });
  } catch (error) {
    logger.error("Error updating therapist", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: "Failed to update therapist" });
  }
});

router.get('/therapists/:id/signature', isAuthenticated, async (req: any, res) => {
  try {
    const therapistId = req.params.id;
    const user = await storage.getUser(therapistId);

    // The caller's own record, or a colleague in the caller's own practice.
    // Anyone else reads the same as an id that does not exist.
    const callerPracticeId = req.userPracticeId ?? null;
    const isSelf = !!user && user.id === req.user?.claims?.sub;
    const isColleague = !!user && callerPracticeId !== null && user.practiceId === callerPracticeId;
    if (!user || (!isSelf && !isColleague)) {
      return res.status(404).json({ message: "Therapist not found" });
    }

    // A therapist without a saved signature is a normal state (they simply
    // haven't uploaded one yet), not an error — return 200 with a null
    // signature so the client doesn't log a 404 on every SOAP page load.
    res.json({
      signature: user.digitalSignature || null,
      name: `${user.firstName} ${user.lastName}`,
      credentials: user.credentials
    });
  } catch (error) {
    logger.error("Error fetching signature", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: "Failed to fetch signature" });
  }
});

router.post('/therapists', isAuthenticated, isAdmin, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const { email, firstName, lastName, credentials, licenseNumber, npiNumber } = req.body;

    if (!email || !firstName || !lastName) {
      return res.status(400).json({ message: "Email, first name, and last name are required" });
    }

    const id = `therapist-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

    const newTherapist = await storage.upsertUser({
      id,
      email,
      firstName,
      lastName,
      practiceId,
      role: 'therapist',
      credentials,
      licenseNumber,
      npiNumber
    });

    res.status(201).json({
      id: newTherapist.id,
      email: newTherapist.email,
      firstName: newTherapist.firstName,
      lastName: newTherapist.lastName,
      credentials: newTherapist.credentials,
      licenseNumber: newTherapist.licenseNumber,
      npiNumber: newTherapist.npiNumber,
      hasSignature: false
    });
  } catch (error) {
    logger.error("Error creating therapist", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: "Failed to create therapist" });
  }
});

// ==================== DEMO / DEV ACCOUNTS ====================

// Demo accounts that can be auto-created and logged into: server/services/demoAccounts.ts

// Demo login endpoint - creates demo user if needed and logs in.
// SAFE IN PRODUCTION: every demo account is bound to the isolated demo practice
// (practices.isDemo = true), provisioned + seeded by ensureDemoPractice(). This
// endpoint can NEVER land on a real practice — the earlier prod exposure was
// caused by defaulting to the first practice in the DB; that is now impossible.
// Applied only while the demo sign-in is switched on; when it is off the route
// answers 404 below and there is nothing to limit.
const demoLoginRateLimit = async (req: any, res: any, next: any) => {
  if (!isDemoLoginEnabled()) return next();
  const { demoLoginLimiter } = await import('../middleware/rate-limiter');
  return demoLoginLimiter(req, res, next);
};

router.post('/demo-login', demoLoginRateLimit, async (req: any, res) => {
  // Demo environment: a sign-in and a reset never overlap. The sign-in holds
  // the reset gate (shared with other sign-ins) from before it looks up the
  // practice until its session has been stored, so a reset cannot replace
  // the practice underneath it or leave a session that points at the old one.
  if (!isDemoEnvironment() || !isDemoLoginEnabled()) return demoLogin(req, res);
  const busy = () => {
    if (res.headersSent) return;
    res.set('Retry-After', '10');
    res.status(503).json({ message: 'The demo is being reset. Try again in a moment.' });
  };
  const { withDemoResetGate, DemoGateRevoked, DEMO_RESET_LEDGER_TABLE } = await import('../services/demoReset');
  const { DemoSignInFence } = await import('../services/demoSessionStore');
  let fence: InstanceType<typeof DemoSignInFence> | undefined;
  try {
    const gate = await withDemoResetGate('shared', async (held) => {
      const over = () => res.closed || res.destroyed || res.writableFinished;
      // The caller went away while this request waited at the gate.
      if (over()) return;
      // The reset generation this sign-in belongs to, read while it holds
      // the gate (no reset can be under way). Its session is stamped with
      // this and with nothing later, and is tied to the gate: see
      // DemoSignInFence.
      const read = await held.client.query(`SELECT COALESCE(max(id), 0)::int AS epoch FROM ${DEMO_RESET_LEDGER_TABLE}`);
      const mine = new DemoSignInFence(Number(read.rows[0].epoch), held);
      fence = mine;
      mine.attach(req);
      held.onRevoke(() => mine.revoke());
      // Hold the gate until the answer has gone out. A response that is
      // aborted closes, which also ends the hold.
      const finished = new Promise<void>((resolve) => {
        res.once('finish', () => resolve());
        res.once('close', () => resolve());
      });
      await demoLogin(req, res, mine);
      if (!over()) await finished;
      // Cut off before the answer was fully sent: the caller never got the
      // session, so it is not kept.
      if (!res.writableFinished) await mine.revoke();
    });
    if (!gate.ran) busy();
  } catch (error) {
    if (error instanceof DemoGateRevoked) {
      // The gate is gone, so a reset may now run. By now the fence has
      // removed anything this sign-in stored and will refuse anything it
      // tries to store later. It must not answer as signed in either.
      await fence?.revoke();
      req.session = null;
      if (res.headersSent) res.destroy();
      else busy();
      return;
    }
    logger.error('Demo login error', { error: error instanceof Error ? error.name : 'error' });
    if (!res.headersSent) res.status(500).json({ message: 'Demo login failed' });
  }
});

/**
 * `fence` is given only in the demo environment (see the route above).
 * Without it this behaves exactly as it always has.
 */
async function demoLogin(req: any, res: Response, fence?: { revoked: boolean; epoch: number; commit: (req: any) => Promise<boolean> }) {
  // Off unless DEMO_LOGIN_ENABLED=true (server/services/demoLoginGate.ts):
  // a public, credential-free login is not something to leave reachable by
  // default. 404, as if the route did not exist.
  if (!isDemoLoginEnabled()) {
    return res.status(404).json({ message: 'Not found' });
  }
  try {
    const { hashPassword } = await import('../services/passwordService');
    const { ensureDemoPractice } = await import('../services/demoPractice');
    const requestedEmail = (req.body?.email || 'demo@therapybill.com').toLowerCase().trim();
    const demoAccount = DEMO_ACCOUNTS[requestedEmail];
    if (!demoAccount) {
      return res.status(400).json({ message: 'Invalid demo account' });
    }

    // Provision (idempotent) and resolve the isolated demo practice. A demo
    // account is only ever bound to this practice.
    const demoPractice = await ensureDemoPractice();
    if (!demoPractice?.isDemo) {
      logger.error('Demo login aborted: resolved practice is not a demo practice', {
        practiceId: demoPractice?.id,
      });
      return res.status(500).json({ message: 'Demo unavailable' });
    }

    // Inside the dedicated demo environment the account has the tour's role;
    // everywhere else, the role it has always had.
    const baselineRole = demoAccountBaselineRole(requestedEmail, isDemoEnvironment());
    let user = await storage.getUserByEmail(requestedEmail);
    // Ensure role matches expected demo role
    if (user && user.role !== baselineRole) {
      await storage.updateUserRole(user.id, baselineRole);
      user = await storage.getUserByEmail(requestedEmail);
    }
    // Keep the demo account pinned to the demo practice (repairs any user that
    // predates the isolated demo practice, e.g. bound to practice 1).
    if (user && user.practiceId !== demoPractice.id) {
      await storage.updateUser(user.id, { practiceId: demoPractice.id } as any);
      user = await storage.getUserByEmail(requestedEmail);
    }
    if (!user) {
      user = await storage.createUserWithPassword({
        email: requestedEmail,
        passwordHash: await hashPassword(demoAccount.password),
        firstName: demoAccount.firstName,
        lastName: demoAccount.lastName,
        practiceId: demoPractice.id,
        role: baselineRole,
      });
      logger.info('Demo user created', { email: requestedEmail, practiceId: demoPractice.id });
    }
    // Demo environment: the session mark names the account as it is stored
    // now, read back by its address, and only if that is the account being
    // signed in, on the sample practice. Otherwise there is no sign-in.
    let markedAccountId: string | null = null;
    if (fence) {
      const stored = await storage.getUserByEmail(requestedEmail);
      if (!stored || stored.id !== user.id || stored.practiceId !== demoPractice.id) {
        logger.error('Demo login: stored account does not match the sign-in');
        return res.status(500).json({ message: 'Demo login failed', detail: 'account' });
      }
      markedAccountId = stored.id;
    }
    // Log in the demo user directly via session
    const userObj = { claims: { sub: user.id } };
    // Demo environment: this sign-in lost the reset gate while it was
    // working (see the route). It goes no further.
    if (fence?.revoked) return;
    req.login(userObj, (err: any) => {
      // Demo environment: already answered ("try again") because the gate
      // was lost. There is nothing left to say, and no session to issue.
      if (fence && (fence.revoked || res.headersSent)) return;
      if (err) {
        logger.error('Demo req.login error', { error: err instanceof Error ? err.message : String(err) });
        return res.status(500).json({ message: 'Demo login failed', detail: 'session' });
      }
      if (req.session) {
        (req.session as any).mfaVerifiedAt = Date.now();
        (req.session as any).mfaUserId = user!.id;
      }
      // Demo environment: mark the session as issued here, under the gate,
      // for this account on this practice in this reset epoch. Without a
      // mark the session cannot be used for anything protected, so if it
      // cannot be written there is no sign-in.
      if (fence) {
        try {
          mintDemoSessionMark(req, { userId: markedAccountId!, practiceId: demoPractice.id, epoch: fence.epoch });
        } catch (error) {
          logger.error('Demo login: session could not be marked', { error: error instanceof Error ? error.message : String(error) });
          req.session = null;
          return res.status(500).json({ message: 'Demo login failed', detail: 'session' });
        }
      }
      const answer = () =>
        res.json({
          message: 'Demo login successful',
          user: { id: user!.id, email: user!.email, firstName: user!.firstName, lastName: user!.lastName, role: user!.role },
        });
      if (!fence) return answer();
      // Demo environment: the session is stored, with the gate confirmed
      // held, before the answer says "signed in".
      void fence.commit(req).then((issued) => {
        if (res.headersSent) return;
        if (issued) return answer();
        req.session = null;
        res.set('Retry-After', '10');
        res.status(503).json({ message: 'The demo is being reset. Try again in a moment.' });
      });
    });
  } catch (error) {
    if (fence && (fence.revoked || res.headersSent)) return;
    logger.error('Demo login error', { error: error instanceof Error ? error.stack : String(error) });
    res.status(500).json({ message: 'Demo login failed', detail: error instanceof Error ? error.message : 'unknown' });
  }
}

// Development user endpoint - DISABLED IN PRODUCTION
if (process.env.NODE_ENV === 'development' && process.env.ENABLE_DEV_USER === 'true') {
  router.get('/dev-user', authLimiter, async (_req, res) => {
    res.json({
      id: 'dev-user-123',
      email: 'dev@example.com',
      firstName: 'Dev',
      lastName: 'User',
      profileImageUrl: null,
      role: 'admin'
    });
  });
}

export default router;
