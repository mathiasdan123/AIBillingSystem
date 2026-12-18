import passport from "passport";
import session from "express-session";
import type { Express, RequestHandler } from "express";
import connectPg from "connect-pg-simple";
import { storage } from "./storage";
import { isPlatformAdminEmail } from "./services/platformAdmin";
import { isAllowedWithoutPractice, isPlatformFunctionPath, NO_PRACTICE_RESPONSE } from "./utils/practiceScope";
import localAuthRoutes from "./routes/localAuth";
import { isDemoEnvironment } from "./services/demoEnvironment";
import { guardDemoSessionStore, noteDemoRequestEpoch } from "./services/demoSessionStore";

// Detect environment for logging
const isLocalDev = process.env.NODE_ENV === 'development';
const isProduction = process.env.NODE_ENV === 'production';

// Clean connection string - remove unsupported parameters
function getCleanConnectionString(): string {
  const connStr = process.env.DATABASE_URL || '';
  // Remove channel_binding parameter (Neon-specific, not supported by connect-pg-simple)
  return connStr.replace(/[&?]channel_binding=[^&]*/g, '');
}

// Log environment info
if (isLocalDev) {
  console.log('Running in development mode with local authentication');
}
if (isProduction) {
  console.log('Running in production mode with local authentication');
}

// Production: 30-minute rolling idle lifetime (each request resets it). The
// browser keeps an active user's session alive with a light ping (see
// client/src/lib/sessionKeepAlive.ts). Development: 1 week.
export const PRODUCTION_SESSION_TTL_MS = 30 * 60 * 1000;
export const DEVELOPMENT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function getSessionTtlMs(production: boolean): number {
  return production ? PRODUCTION_SESSION_TTL_MS : DEVELOPMENT_SESSION_TTL_MS;
}

/** The PostgreSQL session store, once created, so shutdown can close its connections. */
let activeSessionStore: { close?: () => unknown } | null = null;

/** For shutdown: close the session store's own database connections and prune timer. */
export async function closeSessionStore(): Promise<void> {
  const closing = activeSessionStore;
  activeSessionStore = null;
  if (closing?.close) await Promise.resolve(closing.close()).catch(() => {});
}

export function getSession() {
  const sessionTtl = getSessionTtlMs(isProduction);

  // Use memory store for development to avoid PostgreSQL session store issues
  if (isLocalDev) {
    return session({
      secret: process.env.SESSION_SECRET!,
      resave: false,
      saveUninitialized: false,
      rolling: true, // Reset timer on activity
      name: 'therapybill.sid',
      cookie: {
        httpOnly: true,
        secure: false, // Allow HTTP in development
        maxAge: sessionTtl,
        sameSite: 'lax',
      },
    });
  }

  // Use PostgreSQL store for production
  const pgStore = connectPg(session);
  const sessionStore = new pgStore({
    conString: getCleanConnectionString(),
    // Demo environment: the application's login cannot create tables; the
    // sessions table comes from the schema push and startup checks for it.
    createTableIfMissing: !isDemoEnvironment(),
    ttl: sessionTtl / 1000, // connect-pg-simple expects seconds
    tableName: "sessions",
  });
  activeSessionStore = sessionStore;
  return session({
    secret: process.env.SESSION_SECRET!,
    // Demo environment: sessions from before a nightly reset are never
    // honoured or written back. Elsewhere the store is used as it is.
    store: isDemoEnvironment() ? guardDemoSessionStore(sessionStore) : sessionStore,
    resave: false,
    saveUninitialized: false,
    rolling: true, // HIPAA: Reset timer on activity
    name: 'therapybill.sid',
    cookie: {
      httpOnly: true,
      secure: true,
      maxAge: sessionTtl,
      // HIPAA: strict sameSite prevents CSRF; all auth is API-based so no cross-origin form posts needed
      sameSite: 'strict',
    },
  });
}

export async function setupAuth(app: Express) {
  app.set("trust proxy", 1);
  // Demo environment: each request first notes the reset epoch it arrived
  // in, which is what any session it stores is stamped with. Elsewhere
  // nothing is added.
  if (isDemoEnvironment()) app.use(noteDemoRequestEpoch());
  app.use(getSession());
  app.use(passport.initialize());
  app.use(passport.session());

  // Configure passport serialization
  passport.serializeUser((user: Express.User, cb) => {
    cb(null, user);
  });

  passport.deserializeUser((user: Express.User, cb) => {
    cb(null, user);
  });

  // Mount local authentication routes
  app.use('/api/auth', localAuthRoutes);

  // Legacy route compatibility - redirect old /api/login to new auth system
  app.get("/api/login", (_req, res) => {
    // Redirect to frontend login page
    res.redirect('/?login=true');
  });

  // Legacy route compatibility - redirect old /api/logout
  app.get("/api/logout", (req, res) => {
    // Clear MFA verification on logout
    if ((req as any).session) {
      delete (req as any).session.mfaVerifiedAt;
      delete (req as any).session.mfaUserId;
      delete (req as any).session.pendingMfaUserId;
    }

    req.logout((err) => {
      if (err) {
        console.error('Logout error:', err);
      }
      req.session?.destroy((destroyErr) => {
        if (destroyErr) {
          console.error('Session destroy error:', destroyErr);
        }
        res.clearCookie('therapybill.sid');
        res.redirect('/');
      });
    });
  });

  // Legacy callback route (not needed for local auth but kept for compatibility)
  app.get("/api/callback", (_req, res) => {
    res.redirect('/');
  });
}

export const isAuthenticated: RequestHandler = async (req, res, next) => {
  const user = req.user as any;

  if (!req.isAuthenticated() || !user) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  // Fetch user from storage to get practiceId and role for authorization
  const userId = user.claims?.sub;
  if (userId) {
    try {
      const dbUser = await storage.getUser(userId);
      if (dbUser) {
        // Attach user practice info for multi-tenancy authorization
        (req as any).userPracticeId = dbUser.practiceId;
        (req as any).userRole = dbUser.role;
        (req as any).userEmail = dbUser.email;
        // Platform (founder) admin may resolve any practice; a regular
        // practice admin is tenant-scoped to their own practice. Gates the
        // cross-practice branch of getAuthorizedPracticeId (multi-tenant
        // isolation — a practice admin must not read another tenant via
        // ?practiceId=).
        (req as any).isPlatformAdmin = isPlatformAdminEmail(dbUser.email);
      }
    } catch (error) {
      console.error('Error fetching user practice info:', error);
    }
  }

  // Check token expiration (only for OAuth/token-based auth, not local password auth)
  if (user.expires_at) {
    const now = Math.floor(Date.now() / 1000);
    if (now > user.expires_at) {
      return res.status(401).json({ message: "Session expired" });
    }
  }
  // Local auth sessions don't have expires_at — session expiry is handled by express-session maxAge

  // An account with no practice acts in none. Unless the route is one of the
  // few such an account still needs (its own sign-in state and second-factor
  // setup), it stops here -- so no route, present or future, can treat a
  // missing practice as some default one. This also covers a user row that
  // could not be loaded. A platform admin with no practice is let through to
  // the platform functions only, never to a practice-scoped route.
  if (!(req as any).userPracticeId && !isAllowedWithoutPractice(req)) {
    const platformFunction = (req as any).isPlatformAdmin === true && isPlatformFunctionPath(req);
    if (!platformFunction) {
      return res.status(403).json(NO_PRACTICE_RESPONSE);
    }
  }

  return next();
};
