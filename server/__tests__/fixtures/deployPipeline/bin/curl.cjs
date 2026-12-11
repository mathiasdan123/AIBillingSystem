// Fake curl for the deploy pipeline tests: answers from the state file,
// logs the request, never opens a connection.
const fs = require('fs');
const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'));
const argv = process.argv.slice(2);
let method = null, out = null, format = '', data = null, url = null;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '-X') method = argv[++i];
  else if (a === '-o') out = argv[++i];
  else if (a === '-w') format = argv[++i];
  else if (a === '-d') data = argv[++i];
  else if (a === '--max-time' || a === '-H' || a === '-c' || a === '-b') i++;
  else if (a.startsWith('-')) continue;
  else url = a;
}
method = method || (data !== null ? 'POST' : 'GET');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tool: 'curl', job: process.env.FAKE_JOB, role: process.env.FAKE_ROLE || null, method, url, data }) + '\n');
const answer = state.http[`${method} ${url}`];
if (answer && answer.transportError) process.exit(28);
const status = answer ? answer.status : 404;
const body = answer ? (typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body)) : '{}';
if (out) fs.writeFileSync(out, body);
else process.stdout.write(body);
process.stdout.write(format.replace(/\\n/g, '\n').replace(/%\{http_code\}/g, String(status)));
