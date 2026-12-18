#!/usr/bin/env node
/**
 * Server build script for production
 * Uses esbuild to bundle the server with proper dead code elimination
 */

import * as esbuild from 'esbuild';

const result = await esbuild.build({
  // index: the server. demoMigrationGuard: the check that must pass before a
  // schema push in the demo environment (npm run db:push:demo). demoMigrate:
  // what the demo migration task runs after that push (npm run db:migrate:demo).
  entryPoints: ['server/index.ts', 'server/demoMigrationGuard.ts', 'server/demoMigrate.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outdir: 'dist',
  packages: 'external',
  sourcemap: true,
  // This is the key: define process.env.NODE_ENV as "production" string
  // This enables dead code elimination for development-only code
  define: {
    'process.env.NODE_ENV': '"production"'
  },
  logLevel: 'info',
});

// Verify the build
if (result.errors.length > 0) {
  console.error('Build failed with errors:', result.errors);
  process.exit(1);
}

console.log('Server build completed successfully');
