// Fake AWS CLI for the deploy pipeline tests. Reads and updates a JSON state
// file, appends every call to a log, and never touches the network.
const fs = require('fs');
const statePath = process.env.FAKE_STATE;
const logPath = process.env.FAKE_LOG;
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const argv = process.argv.slice(2);
const [service, op] = argv;
const flags = {};
const positional = [];
for (let i = 2; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const values = [];
    while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) values.push(argv[++i]);
    flags[a.slice(2)] = values;
  } else positional.push(a);
}
const one = (name) => (flags[name] || [])[0];
fs.appendFileSync(logPath, JSON.stringify({ tool: 'aws', job: process.env.FAKE_JOB, service, op, flags, positional }) + '\n');
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
const fail = (message, code = 254) => { process.stderr.write(message + '\n'); process.exit(code); };
const familyOf = (arn) => (/task-definition\/([^:]+):/.exec(arn || '') || [])[1];

let result;
const key = `${service} ${op}`;
if (key === 's3 cp') {
  result = 'upload: ok';
} else if (key === 'codebuild start-build') {
  state.builds = (state.builds || 0) + 1;
  if (state.codebuild.status === 'SUCCEEDED') state.ecr.latest = state.codebuild.digest;
  save();
  result = { build: { id: `build-${state.builds}` } };
} else if (key === 'codebuild batch-get-builds') {
  result = { builds: [{ buildStatus: state.codebuild.status }] };
} else if (key === 'ecr describe-images') {
  result = { imageDetails: state.ecr.latest ? [{ imageDigest: state.ecr.latest }] : [] };
} else if (key === 'ecs describe-services') {
  result = {
    services: (flags.services || []).filter((n) => state.services[n]).map((n) => ({
      serviceName: n,
      status: state.services[n].status || 'ACTIVE',
      taskDefinition: state.services[n].taskDefinition,
      networkConfiguration: state.services[n].networkConfiguration,
    })),
  };
} else if (key === 'ecs describe-task-definition') {
  const definition = state.taskDefs[one('task-definition')];
  if (!definition) fail('task definition not found');
  result = { taskDefinition: definition };
} else if (key === 'ecs run-task') {
  const family = familyOf(one('task-definition'));
  const spec = (state.runTask || {})[family] || {};
  result = { tasks: spec.startFails ? [] : [{ taskArn: `arn:fake:task/migrate/${family}` }] };
} else if (key === 'ecs wait') {
  result = '';
} else if (key === 'ecs describe-tasks') {
  result = {
    tasks: (flags.tasks || []).map((arn) => {
      const migrate = /^arn:fake:task\/migrate\/(.+)$/.exec(arn);
      if (migrate) {
        const spec = (state.runTask || {})[migrate[1]] || {};
        return {
          taskArn: arn,
          stoppedReason: spec.reason || 'Essential container in task exited',
          containers: [{ exitCode: spec.exitCode === undefined ? 0 : spec.exitCode, imageDigest: spec.imageDigest || state.ecr.latest }],
        };
      }
      const [, svc, index] = /^arn:fake:task\/svc\/([^/]+)\/(\d+)$/.exec(arn);
      return { taskArn: arn, containers: [{ imageDigest: state.services[svc].runningDigests[Number(index)] }] };
    }),
  };
} else if (key === 'ecs update-service') {
  const svc = state.services[one('service')];
  if (!svc) fail('service not found');
  if (svc.updateFails) fail('update failed');
  if (!svc.rolloutKeepsOldImage) svc.runningDigests = svc.runningDigests.map(() => state.ecr.latest);
  (state.afterRollout || {})[one('service')] && Object.assign(state.ecr, state.afterRollout[one('service')].ecr || {});
  save();
  result = { service: { serviceName: one('service') } };
} else if (key === 'ecs list-tasks') {
  const name = one('service-name');
  result = { taskArns: (state.services[name].runningDigests || []).map((_d, i) => `arn:fake:task/svc/${name}/${i}`) };
} else {
  fail(`fake aws: unsupported call ${key}`, 99);
}

// --query: the plain paths the workflow uses (a.b[0].c).
const query = one('query');
if (query && typeof result === 'object') {
  for (const part of query.split('.')) {
    const m = /^([A-Za-z]+)(?:\[(\d+)\])?$/.exec(part);
    if (!m) fail(`fake aws: unsupported query ${query}`, 99);
    result = result == null ? result : result[m[1]];
    if (m[2] !== undefined && result != null) result = result[Number(m[2])];
  }
}
const output = one('output') || 'json';
if (typeof result === 'string') process.stdout.write(result === '' ? '' : result + '\n');
else if (output === 'text' && (result === null || result === undefined)) process.stdout.write('None\n');
else if (output === 'text' && typeof result !== 'object') process.stdout.write(String(result) + '\n');
else process.stdout.write(JSON.stringify(result) + '\n');
