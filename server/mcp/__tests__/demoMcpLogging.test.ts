/**
 * Demo: MCP, OAuth and transport log lines carry only fixed messages, known
 * labels or safe codes. Non-demo output is unchanged. Mock-only.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../../db', () => ({ dbReady: Promise.resolve(), db: {} }));
vi.mock('../auth', () => ({ authenticateKey: vi.fn() }));
vi.mock('../../services/logger', () => ({ default: log }));
vi.mock('../../middleware/auditMiddleware', () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../storage', () => ({ storage: { getPractice: vi.fn() } }));

import { TherapyBillOAuthProvider } from '../oauth-provider';
import { withAudit } from '../audit';
import { knownToolLabel } from '../../services/demoSafeLogging';

class FakeStore {
  rows = new Map<string, any>();
  async put(_k: string, key: string, payload: unknown) { this.rows.set(key, JSON.parse(JSON.stringify(payload))); }
  async get(_k: string, key: string) { return this.rows.get(key); }
  async take(_k: string, key: string) { const v = this.rows.get(key); this.rows.delete(key); return v; }
  async cleanup() {}
}

const VISITOR = 'visitor-chosen-connector-name';
const ctx = { practiceId: 7, userId: 'demo-visitor-3' } as any;
const allLogged = () => JSON.stringify([...log.info.mock.calls, ...log.warn.mock.calls, ...log.error.mock.calls]);

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllEnvs());

describe('connector registration and token log lines', () => {
  it('demo: fixed messages with no client name, client ID or token material', async () => {
    vi.stubEnv('DEMO_ENVIRONMENT', 'true');
    const provider = new TherapyBillOAuthProvider(new FakeStore() as any);
    await provider.clientsStore.registerClient({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], client_name: VISITOR } as any);
    await provider.revokeToken!({ client_id: 'tbai_client_x' } as any, { token: 'tbai_secretprefix1234567', client_id: 'x' } as any).catch(() => {});
    expect(log.info).toHaveBeenCalledWith('MCP OAuth: registered client', {});
    expect(allLogged()).not.toMatch(/visitor-chosen|tbai_client|tbai_secret/);
  });

  it('non-demo: the original data is logged, unchanged', async () => {
    const provider = new TherapyBillOAuthProvider(new FakeStore() as any);
    const client = await provider.clientsStore.registerClient({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], client_name: VISITOR } as any);
    expect(log.info).toHaveBeenCalledWith('MCP OAuth: registered client', { clientId: client.client_id, clientName: VISITOR });
  });
});

describe('the MCP tool-failure log (withAudit)', () => {
  const failing = (name: string) => withAudit(name, 'patient', false, async () => { throw new Error('visitor@example.test quoted /api/patients/55'); });

  it('demo: fixed message, a registered tool label and the error class only; the tool result is unchanged', async () => {
    vi.stubEnv('DEMO_ENVIRONMENT', 'true');
    const out = await failing('get_patient')({}, ctx);
    expect(log.error).toHaveBeenCalledWith('MCP tool failed', { tool: 'get_patient', errorClass: 'Error' });
    expect(allLogged()).not.toMatch(/visitor@|\/api\/|demo-visitor|"practiceId"/);
    expect(JSON.parse(out.content[0].text)).toEqual({ success: false, error: 'visitor@example.test quoted /api/patients/55' });
  });

  it('demo: an unregistered tool name is logged as the fixed fallback', async () => {
    vi.stubEnv('DEMO_ENVIRONMENT', 'true');
    await failing('visitor_made_this_up')({}, ctx);
    expect(log.error).toHaveBeenCalledWith('MCP tool failed', { tool: 'unlabeled', errorClass: 'Error' });
    expect(knownToolLabel(42)).toBe('unlabeled');
  });

  it('non-demo: the original line, with the tool name, error and identifiers', async () => {
    await failing('get_patient')({}, ctx);
    expect(log.error).toHaveBeenCalledWith('MCP tool get_patient failed', {
      error: 'visitor@example.test quoted /api/patients/55', practiceId: 7, userId: 'demo-visitor-3',
    });
  });
});

describe('the remaining mounted MCP/OAuth/transport sites use the helpers', () => {
  const read = (f: string) => readFileSync(path.resolve(__dirname, '..', '..', f), 'utf8');
  it('no raw error text, client data or token prefix is logged outside a helper', () => {
    expect(read('routes/mcp-transport.ts')).toMatch(/logger\.error\('MCP transport error', errorLogData\(/);
    expect(read('routes.ts')).toMatch(/logger\.error\('MCP OAuth callback error', errorLogData\(/);
    expect(read('mcp/auth.ts')).toMatch(/Failed to update MCP key lastUsedAt', errorLogData\(/);
    expect(read('mcp/oauth-state-store.ts')).toMatch(/MCP OAuth state cleanup failed', errorLogData\(/);
    const oauth = read('mcp/oauth-provider.ts');
    expect((oauth.match(/demoOrRaw\(/g) ?? []).length).toBe(4);
    expect(oauth).not.toMatch(/logger\.info\('[^']*',\s*\{/); // every data argument goes through demoOrRaw
  });
});
