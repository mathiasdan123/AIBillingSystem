import express, { type Express, type Response } from "express";
import fs from "fs";
import path from "path";

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

// Hashed asset URLs Vite emits (filenames contain content hashes), safe to
// cache forever. Everything else (index.html, favicon, manifest, etc.) must
// be revalidated every request so users pick up new builds within one reload.
const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
const NO_CACHE = "no-cache, no-store, must-revalidate, max-age=0";

export function setStaticCacheHeaders(res: Response, filepath: string): void {
  // Vite puts hashed bundles under /assets/ by default; we keep the same
  // convention. Anything served from that directory has a content hash in
  // its filename, so the URL itself changes on every build.
  if (filepath.includes(`${path.sep}assets${path.sep}`)) {
    res.setHeader("Cache-Control", IMMUTABLE_CACHE);
  } else {
    res.setHeader("Cache-Control", NO_CACHE);
  }
}

/** Marks the page shell as served by the demo environment; read by the client before it starts. */
export const DEMO_SHELL_META = '<meta name="app-environment" content="demo" />';

/** The page shell with the demo marker placed first in <head>. */
export function markShellAsDemo(html: string): string {
  if (html.includes(DEMO_SHELL_META)) return html;
  const marked = html.replace(/<head(\s[^>]*)?>/i, (head) => `${head}\n    ${DEMO_SHELL_META}`);
  if (marked === html) throw new Error("The page shell has no <head>, so it cannot be marked as demo");
  return marked;
}

/**
 * True when a request path names the page shell: the site root, or a file
 * called index.html however the path spells it (other letter case, encoded
 * characters, "." and ".." segments, repeated or trailing slashes). A path
 * that cannot be decoded is not the shell; the static handler rejects it.
 */
export function isShellRequestPath(requestPath: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return false;
  }
  const normalized = path.posix.normalize(`/${decoded.replace(/\\/g, "/")}`).replace(/\/+$/, "");
  if (normalized === "") return true;
  return path.posix.basename(normalized).toLowerCase() === "index.html";
}

export function serveStatic(
  app: Express,
  distPath = path.resolve(import.meta.dirname, "public"),
  options: { demo?: boolean } = {},
) {

  if (!fs.existsSync(distPath)) {
    throw new Error(
      `Could not find the build directory: ${distPath}, make sure to build the client first`,
    );
  }

  // Block source maps from being served publicly (they go to Sentry, not browsers)
  app.use("*.map", (_req, res) => {
    res.status(404).end();
  });

  // The shell is read once here: the build output does not change while the
  // process runs, so serving it does no file-system work per request.
  const shellFile = fs.readFileSync(path.resolve(distPath, "index.html"));
  const shell = options.demo ? Buffer.from(markShellAsDemo(shellFile.toString("utf8")), "utf8") : shellFile;
  const sendShell = (res: Response) => {
    res.setHeader("Cache-Control", NO_CACHE);
    res.type("html").send(shell);
  };

  // Demo environment: the shell on disk is the unmarked one, so it must
  // never be served from disk. Every request that names the shell -- "/",
  // "/index.html", or any other spelling of it -- is answered here with the
  // marked shell, before the static handler can see it. Everything else
  // (assets, other files) goes on to the static handler unchanged.
  if (options.demo) {
    app.use((req, res, next) => {
      if ((req.method === "GET" || req.method === "HEAD") && isShellRequestPath(req.path)) {
        return sendShell(res);
      }
      next();
    });
  }

  app.use(
    express.static(distPath, {
      setHeaders: setStaticCacheHeaders,
      // Demo: no directory index either, so nothing but the handler above
      // and the fallback below can answer with the shell.
      index: options.demo ? false : undefined,
    }),
  );

  // SPA fallback — every unknown URL gets the HTML shell. Must NEVER be
  // cached, or users keep loading a stale shell that points at old bundles.
  app.use("*", (_req, res) => {
    sendShell(res);
  });
}
