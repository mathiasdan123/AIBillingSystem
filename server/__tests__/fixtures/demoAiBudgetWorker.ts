/**
 * One simulated application task for the demo AI budget tests. Run as its
 * own process so that nothing in memory is shared with the other tasks.
 *
 * Real: the model client exactly as the server builds it (createAiClient),
 * the budget guard, the admit statement, Postgres. Fake: the provider. The
 * process-wide fetch is replaced, so "reached the provider" means "fetch was
 * called", and no network is used.
 *
 * argv[2] is JSON: { url, calls, guard, startAt }. Prints one JSON line.
 */
import pg from 'pg';

const args = JSON.parse(process.argv[2] ?? '{}') as { url?: string; calls: number; guard: boolean; startAt?: number };

let fetches = 0;
globalThis.fetch = (async () => {
  fetches++;
  return new Response(
    JSON.stringify({
      id: 'msg_fake', type: 'message', role: 'assistant', model: 'fake',
      content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}) as typeof fetch;

async function main() {
  const { createAiClient } = await import('../../services/aiProvider');
  const budget = await import('../../services/demoAiBudget');
  let pool: pg.Pool | null = null;
  let installError: string | null = null;
  if (args.guard) {
    pool = new pg.Pool({ connectionString: args.url, max: 4 });
    const query = (text: string, values: unknown[]) => pool!.query(text, values);
    try {
      budget.installDemoAiBudgetGuard(() => budget.admitDemoAiCall({ query }));
    } catch (error) {
      installError = error instanceof Error ? error.message : String(error);
    }
  }
  const client = createAiClient();
  if (args.startAt) await new Promise((resolve) => setTimeout(resolve, Math.max(0, args.startAt! - Date.now())));
  const outcomes = await Promise.all(
    Array.from({ length: args.calls }, () =>
      client.messages
        .create({ model: 'claude-haiku-4-5', max_tokens: 8, messages: [{ role: 'user', content: 'synthetic' }] })
        .then(() => 'ok', (error: unknown) => (error as { code?: string })?.code ?? 'other'),
    ),
  );
  const tally: Record<string, number> = {};
  for (const outcome of outcomes) tally[outcome] = (tally[outcome] ?? 0) + 1;
  await pool?.end();
  console.log(JSON.stringify({ tally, fetches, installed: budget.demoAiBudgetGuardInstalled(), installError }));
}

main().catch((error) => {
  console.log(JSON.stringify({ fatal: error instanceof Error ? error.message : String(error) }));
  process.exit(1);
});
