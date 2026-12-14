import { defineConfig } from "drizzle-kit";

const connectionString = process.env.DIRECT_URL || process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error("DIRECT_URL or DATABASE_URL must be set");
}

// Demo environment: an interlock against running the wrong command by
// accident. `npm run db:push:demo` runs the pre-migration check
// (server/demoMigrationGuard.ts) and then sets DEMO_MIGRATION_GUARD_PASSED
// for the push; the plain `npm run db:push` does not, and is stopped here.
//
// What this is NOT: proof that the check ran, or a security boundary. The
// marker is an ordinary environment variable and anyone who can set it can
// skip the check. What actually keeps a demo push away from any other
// database is outside this file: the demo task can reach only the demo
// database on the network, and holds only the demo database's credentials.
//
// This file cannot import server code (it ships without it), so the host
// rule is restated here: the push must be aimed at the host named for the
// demo.
if (String(process.env.DEMO_ENVIRONMENT ?? "").trim().toLowerCase() === "true") {
  if (process.env.DEMO_MIGRATION_GUARD_PASSED !== "1") {
    throw new Error(
      "Demo environment: run the schema push with `npm run db:push:demo`, " +
        "which runs the pre-migration check first.",
    );
  }
  // The guarded command hands the push the ID of the migration run it
  // belongs to. A push without one is not part of any run.
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(process.env.DEMO_MIGRATION_RUN_ID ?? "")) {
    throw new Error(
      "Demo environment: the schema push was not started by a migration run. " +
        "Use `npm run db:push:demo` or `npm run db:migrate:demo`.",
    );
  }
  let pushHost = "";
  try {
    pushHost = new URL(connectionString).hostname.toLowerCase();
  } catch {
    // unreadable connection string: refused below
  }
  const demoHost = String(process.env.DEMO_DATABASE_HOST ?? "").trim().toLowerCase();
  if (!pushHost || !demoHost || pushHost !== demoHost) {
    throw new Error("Demo environment: the schema push is not aimed at the host named by DEMO_DATABASE_HOST.");
  }
}

export default defineConfig({
  out: "./migrations",
  schema: "./shared/schema.ts",
  dialect: "postgresql",
  dbCredentials: {
    url: connectionString,
  },
});
