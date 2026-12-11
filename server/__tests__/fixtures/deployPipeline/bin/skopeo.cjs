// Fake image copy tool for the deploy pipeline tests.
const lib = require('./fakeLib.cjs');
const argv = process.argv.slice(2);
const state = lib.readState();
if (argv[0] === 'login') { process.stdin.resume(); process.stdin.on('data', () => {}); process.stdin.on('end', () => process.exit(0)); return; }
if (argv[0] !== 'copy') { process.stderr.write('fake skopeo: unsupported\n'); process.exit(99); }
const refs = argv.filter((a) => a.startsWith('docker://')).map((a) => a.slice('docker://'.length));
const preserve = argv.includes('--preserve-digests');
const [src, dest] = refs;
const srcRepo = src.split('@')[0].split('/').pop();
const digest = src.split('@')[1];
const [destPath, destTag] = dest.split(':');
const destRepo = destPath.split('/').pop();
const needs = [
  { action: 'ecr:BatchGetImage', resource: lib.arn.repository(srcRepo) },
  { action: 'ecr:PutImage', resource: lib.arn.repository(destRepo) },
];
const denied = needs.find((n) => !lib.allowed(process.env.FAKE_ROLE, n));
lib.log({ tool: 'skopeo', src, dest, preserve, denied: denied ? denied.action : undefined }, state);
if (denied) { process.stderr.write(`AccessDenied: ${denied.action} on ${denied.resource}\n`); process.exit(1); }
if (!preserve) { process.stderr.write('fake skopeo: refusing a copy that does not preserve digests\n'); process.exit(1); }
if ((state.copy || {}).fails || !state.ecr[srcRepo].digests.includes(digest)) { process.stderr.write('copy failed\n'); process.exit(1); }
lib.putTag(state, destRepo, destTag, (state.copy || {}).changesDigest || digest);
lib.writeState(state);
