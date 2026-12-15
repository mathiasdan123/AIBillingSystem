/**
 * The demo application login's table-by-table access list, checked against
 * the schema and against what the server code actually does.
 *
 * No database. The list is what the demo migration grants from, so:
 *   - every table in the schema has a line, and there is no line for a
 *     table that does not exist;
 *   - the list allows every write the code makes, and no write the code
 *     does not make;
 *   - reference data is read-only, and each place the code writes to a
 *     reference table is on the "for review" list, no more and no fewer.
 *
 * When this fails after a code change: add or adjust the line in
 * DEMO_RUNTIME_TABLE_ACCESS (server/services/demoRuntimeGrants.ts). A new
 * write to a reference table is a review question, not a line to add.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEMO_READ_ONLY_REFERENCE_TABLES,
  DEMO_REFERENCE_WRITES_FOR_REVIEW,
  DEMO_RUNTIME_OPS_ACCESS,
  DEMO_RUNTIME_TABLE_ACCESS,
  demoExpectedMigrationFingerprint,
  demoRuntimeGrantStatements,
} from '../services/demoRuntimeGrants';
import { DEMO_REQUIRED_REFERENCE_TABLES } from '../services/demoEnvironment';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const LETTER: Record<string, string> = { INSERT: 'a', UPDATE: 'w', DELETE: 'd' };
// Run by the migration login, not by the application.
const NOT_THE_APPLICATION = ['/__tests__/', '/seeds.ts', '/demoMigrate.ts', '/demoMigrationGuard.ts'];

function schemaTables(): Record<string, string> {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'shared', 'schema.ts'), 'utf8');
  const tables: Record<string, string> = {};
  for (const match of source.matchAll(/export const (\w+)\s*=\s*pgTable\(\s*["'](\w+)["']/g)) tables[match[1]] = match[2];
  return tables;
}

function serverFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) serverFiles(full, out);
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !NOT_THE_APPLICATION.some((skip) => full.includes(skip))) out.push(full);
  }
  return out;
}

/** Table -> the kinds of write the server code makes to it, with one place each is made. */
function writesInCode(): Record<string, Record<string, string>> {
  const tables = schemaTables();
  const names = new Set(Object.values(tables));
  const found: Record<string, Record<string, string>> = {};
  const note = (table: string, op: string, file: string) => { (found[table] ??= {})[op] ??= path.relative(REPO_ROOT, file); };
  for (const file of serverFiles(path.join(REPO_ROOT, 'server'))) {
    const source = fs.readFileSync(file, 'utf8');
    // Query builder: .insert(table) / .update(table) / .delete(table)
    for (const match of source.matchAll(/\.(insert|update|delete)\(\s*([\w.]+)\s*\)/g)) {
      const table = tables[match[2].split('.').pop()!];
      if (table) note(table, match[1].toUpperCase(), file);
    }
    // Statements written out
    for (const match of source.matchAll(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:ONLY\s+)?(?:public\.)?"?(\w+)"?/gi)) {
      if (!names.has(match[2])) continue;
      const keyword = match[1].toUpperCase().split(/\s+/)[0];
      if (keyword === 'UPDATE' && !/^\s+(AS\s+\w+\s+|\w+\s+)?SET\b/i.test(source.slice(match.index! + match[0].length, match.index! + match[0].length + 40))) continue;
      note(match[2], keyword, file);
    }
    // The nightly reset's list of tables it removes demo rows from
    if (file.endsWith(path.join('services', 'demoReset.ts'))) {
      for (const match of source.matchAll(/\{ table: '(\w+)'/g)) if (names.has(match[1])) note(match[1], 'DELETE', file);
    }
  }
  return found;
}

describe('demo application login: the table access list', () => {
  const tables = new Set(Object.values(schemaTables()));
  const writes = writesInCode();
  const reference = new Set(DEMO_READ_ONLY_REFERENCE_TABLES);

  it('has exactly one line for every table in the schema', () => {
    expect(tables.size).toBeGreaterThan(100);
    expect(Object.keys(DEMO_RUNTIME_TABLE_ACCESS).sort()).toEqual([...tables].sort());
    for (const letters of Object.values(DEMO_RUNTIME_TABLE_ACCESS)) expect(letters).toMatch(/^a?r?w?d?$/);
  });

  it('allows every write the code makes, outside reference data', () => {
    const missing: string[] = [];
    for (const [table, ops] of Object.entries(writes)) {
      if (reference.has(table)) continue;
      for (const [op, file] of Object.entries(ops)) {
        if (!DEMO_RUNTIME_TABLE_ACCESS[table]?.includes(LETTER[op])) missing.push(`${table}: ${op} (${file})`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('allows no write the code does not make, and reading comes with any write', () => {
    const excess: string[] = [];
    for (const [table, letters] of Object.entries(DEMO_RUNTIME_TABLE_ACCESS)) {
      if (table === 'sessions') continue; // written by the session store library, not by a statement in this code
      for (const [op, letter] of Object.entries(LETTER)) {
        if (letters.includes(letter) && !writes[table]?.[op]) excess.push(`${table}: ${op}`);
      }
      if (/[awd]/.test(letters)) expect(letters, table).toContain('r');
    }
    expect(excess).toEqual([]);
    expect(DEMO_RUNTIME_TABLE_ACCESS.sessions).toBe('arwd');
  });

  it('keeps reference data read-only', () => {
    expect([...reference].sort()).toEqual([...DEMO_REQUIRED_REFERENCE_TABLES].sort());
    for (const table of reference) expect(DEMO_RUNTIME_TABLE_ACCESS[table], table).toBe('r');
  });

  it('the places the code writes to reference data are exactly the ones listed for review', () => {
    const inCode: Record<string, string[]> = {};
    for (const table of reference) {
      const ops = Object.keys(writes[table] ?? {}).sort();
      if (ops.length > 0) inCode[table] = ops;
    }
    const listed = Object.fromEntries(Object.entries(DEMO_REFERENCE_WRITES_FOR_REVIEW).map(([table, ops]) => [table, [...ops].sort()]));
    expect(inCode).toEqual(listed);
  });

  it('the demo-only tables: rows added and changed, never removed; the migration record and the retry holds read only', () => {
    expect(DEMO_RUNTIME_OPS_ACCESS).toEqual({
      'demo_ops.reset_runs': 'arw',
      'demo_ops.ai_daily_usage': 'arw',
      'demo_ops.migration_state': 'r',
      'demo_ops.migration_holds': 'r',
    });
  });

  it('the grant statements name each table once with exactly its listed privileges, and contain no blanket grant', () => {
    const statements = demoRuntimeGrantStatements('demo_app', 'demo');
    const grants = statements.filter((statement) => /^GRANT (SELECT|INSERT)/.test(statement));
    const granted = Object.fromEntries(grants.map((statement) => {
      const [, privileges, table] = /^GRANT (.+) ON (\S+) TO demo_app$/.exec(statement)!;
      return [table, privileges];
    }));
    expect(Object.keys(granted).length).toBe(grants.length);
    const name: Record<string, string> = { a: 'INSERT', r: 'SELECT', w: 'UPDATE', d: 'DELETE' };
    const expected: Record<string, string> = {};
    for (const [table, letters] of Object.entries(DEMO_RUNTIME_TABLE_ACCESS)) {
      if (letters) expected[`public.${table}`] = letters.split('').map((letter) => name[letter]).join(', ');
    }
    for (const [table, letters] of Object.entries(DEMO_RUNTIME_OPS_ACCESS)) expected[table] = letters.split('').map((letter) => name[letter]).join(', ');
    expect(granted).toEqual(expected);
    for (const statement of statements) {
      if (statement.startsWith('GRANT')) expect(statement).not.toMatch(/ALL TABLES|ALL SEQUENCES|ALL PRIVILEGES|GRANT ALL|TRUNCATE|REFERENCES|TRIGGER|CREATE|TEMP/);
    }
    expect(() => demoRuntimeGrantStatements('app"; DROP TABLE patients; --', 'demo')).toThrow();
  });

  it('the fingerprint is stable, and is a different value for a different access list', async () => {
    const first = await demoExpectedMigrationFingerprint();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await demoExpectedMigrationFingerprint()).toBe(first);
    const access = DEMO_RUNTIME_TABLE_ACCESS as Record<string, string>;
    const was = access.patients;
    access.patients = 'r';
    try {
      expect(await demoExpectedMigrationFingerprint()).not.toBe(first);
    } finally {
      access.patients = was;
    }
    expect(await demoExpectedMigrationFingerprint()).toBe(first);
  });
});
