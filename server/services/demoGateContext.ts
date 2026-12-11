/**
 * The connection that holds the demo reset gate, for the code running
 * under it (server/services/demoReset.ts, withDemoResetGate).
 *
 * Only ever set in the demo environment. Work that needs a database lock of
 * its own while under the gate takes it on this connection instead of
 * holding a second one from the application's pool: a caller that holds one
 * pooled connection while asking for another is how a small pool locks up.
 */
import { AsyncLocalStorage } from 'async_hooks';
import type { PoolClient } from 'pg';

const gateConnection = new AsyncLocalStorage<PoolClient>();

export function runWithDemoGateConnection<T>(client: PoolClient, fn: () => Promise<T>): Promise<T> {
  return gateConnection.run(client, fn);
}

/** The gate's connection when the caller is running under the gate, else undefined. */
export function currentDemoGateConnection(): PoolClient | undefined {
  return gateConnection.getStore();
}
