import { defineConfig } from "drizzle-kit";

const connectionString = process.env.DIRECT_URL || process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error("DIRECT_URL or DATABASE_URL must be set");
}

// Demo environment: a schema push is allowed only after the pre-migration
// check (server/demoMigrationGuard.ts) has passed in the same command, which
// is what `npm run db:push:demo` does. This file cannot import server code
// (it ships without it), so the two rules it enforces are spelled out here:
// the check ran, and the push is aimed at the host named for the demo.
if (String(process.env.DEMO_ENVIRONMENT ?? "").trim().toLowerCase() === "true") {
  if (process.env.DEMO_MIGRATION_GUARD_PASSED !== "1") {
    throw new Error(
      "Demo environment: run the schema push with `npm run db:push:demo`. " +
        "It runs the pre-migration check first; a push without it is refused.",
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
