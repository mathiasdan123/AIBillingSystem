/**
 * One simulated application task for the demo AI budget tests. Run as its
 * own process so that nothing in memory is shared with the other tasks.
 *
 * Real: the model client exactly as the server builds it (createAiClient),
 * its budgeted transport, the admit statement, the application's own
 * database module, Postgres. Fake: the provider. The process-wide fetch is
 * replaced and counted, so "sent to the provider" means "fetch was called",
 * and no network is used.
 *
 * argv[2] is JSON: { calls, respond, appRetries, stream, startAt }.
 * Prints one JSON line.
 */
const args = JSON.parse(process.argv[2] ?? '{}') as {
  calls: number;
  respond?: 'ok' | '500' | '429';
  /** Extra tries the "application" makes after a failed call (not after a budget refusal). */
  appRetries?: number;
  startAt?: number;
};

let sends = 0;
globalThis.fetch = (async () => {
  sends++;
  if (args.respond === '500' || args.respond === '429') {
    return new Response(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'synthetic' } }), {
      status: Number(args.respond),
      headers: { 'content-type': 'application/json', 'retry-after-ms': '1' },
    });
  }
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
  const { demoAiRefusalOf } = await import('../../services/demoAiBudget');
  const client = createAiClient();
  if (args.startAt) await new Promise((resolve) => setTimeout(resolve, Math.max(0, args.startAt! - Date.now())));

  const tally: Record<string, number> = {};
  const count = (key: string) => { tally[key] = (tally[key] ?? 0) + 1; };
  const one = async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        await client.messages.create({ model: 'claude-haiku-4-5', max_tokens: 8, messages: [{ role: 'user', content: 'synthetic' }] });
        return count('ok');
      } catch (error) {
        const refusal = demoAiRefusalOf(error);
        if (refusal) return count(refusal.code);
        if (attempt >= (args.appRetries ?? 0)) return count('provider_error');
      }
    }
  };
  await Promise.all(Array.from({ length: args.calls }, one));
  console.log(JSON.stringify({ tally, sends, maxRetries: (client as unknown as { maxRetries: number }).maxRetries }));
  process.exit(0);
}

main().catch((error) => {
  console.log(JSON.stringify({ fatal: error instanceof Error ? error.message : String(error) }));
  process.exit(1);
});
