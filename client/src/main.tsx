import * as Sentry from "@sentry/react";
import { redactSensitiveUrl, redactTransactionName } from "@shared/redactSensitiveUrl";
import { createRoot } from "react-dom/client";
import App from "./App";
import { installChunkReloadListener } from "./lib/chunkReloadGuard";
import { isBrowserErrorReportingEnabled } from "./lib/appEnvironment";
import { takeDemoStartMarker } from "./lib/demoHandoff";
import "./index.css";
import "./i18n"; // Initialize i18n before rendering

// Demo origin only: clear the one-click start marker from the address before
// anything renders, signed in or not.
takeDemoStartMarker();

// Initialize Sentry for frontend error tracking (optional — no-ops if DSN is not set).
// Never on a page served by the demo environment: the DSN is fixed when the
// client is built, and the same build is served everywhere.
if (isBrowserErrorReportingEnabled(import.meta.env.VITE_SENTRY_DSN)) {
  Sentry.init({
    dsn: import.meta.env.VITE_SENTRY_DSN,
    environment: import.meta.env.MODE,
    release: import.meta.env.VITE_SENTRY_RELEASE || "development",
    tracesSampleRate: import.meta.env.PROD ? 0.2 : 1.0,
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: import.meta.env.PROD ? 1.0 : 0,
    // HIPAA: Strip PHI from breadcrumbs and events before sending
    beforeSend(event) {
      // Strip query strings (may contain patient IDs, search terms)
      if (event.request) {
        delete event.request.cookies;
        delete event.request.query_string;
        // Portal magic links carry the token as a path segment, so the URL
        // itself is a credential. Same redaction as the server — the two must
        // not drift, since leaking it from either side is the same breach.
        if (event.request.url) {
          event.request.url = redactSensitiveUrl(event.request.url);
        }
        if (event.request.headers) {
          delete event.request.headers.cookie;
          delete event.request.headers.authorization;
        }
      }
      if (event.transaction) {
        event.transaction = redactTransactionName(event.transaction);
      }
      // Scrub breadcrumb data (may contain PHI from fetch/XHR bodies)
      if (event.breadcrumbs) {
        event.breadcrumbs = event.breadcrumbs.map((b) => ({
          ...b,
          data: undefined,
        }));
      }
      return event;
    },
    // Traces are sampled independently of errors, so beforeSend never sees
    // them — a fifth of portal requests would otherwise carry their token.
    beforeSendTransaction(event) {
      if (event.request?.url) {
        event.request.url = redactSensitiveUrl(event.request.url);
      }
      if (event.transaction) {
        event.transaction = redactTransactionName(event.transaction);
      }
      return event;
    },
    beforeBreadcrumb(breadcrumb) {
      // Strip XHR/fetch request/response bodies from breadcrumbs
      if (breadcrumb.category === "xhr" || breadcrumb.category === "fetch") {
        if (breadcrumb.data) {
          delete breadcrumb.data.request_body;
          delete breadcrumb.data.response_body;
        }
        // A breadcrumb's url is the fetched endpoint — same leak.
        if (breadcrumb.data?.url) {
          breadcrumb.data.url = redactSensitiveUrl(String(breadcrumb.data.url));
        }
      }
      return breadcrumb;
    },
    // Do not send default PII
    sendDefaultPii: false,
  });
}

// Stale-tab self-healing: after a deploy, a long-lived tab still references
// old hashed JS chunks that no longer exist on the server. Vite fires
// vite:preloadError when a lazy chunk fails to load — reload once (guarded
// against loops) to pick up the new bundle instead of leaving the page blank.
// The route ErrorBoundary in App.tsx covers the same failure when it surfaces
// as a rejected React.lazy() promise instead of the Vite event.
installChunkReloadListener();

createRoot(document.getElementById("root")!).render(<App />);
// Railway rebuild Fri Mar  6 15:28:40 EST 2026
