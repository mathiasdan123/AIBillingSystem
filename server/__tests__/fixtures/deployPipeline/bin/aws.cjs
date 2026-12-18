// Fake AWS CLI for the deploy pipeline tests. Reads and updates a JSON state
// file, appends every call to a log, and never touches the network.
//
// When the calling job has assumed one of the roles in ../policies.json
// (FAKE_ROLE), each call is checked against that role's statements first,
// the way the real service would, and refused with AccessDenied otherwise.
const fs = require('fs');
const path = require('path');
const lib = require('./fakeLib.cjs');

const state = lib.readState();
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
const fail = (message, code = 254) => { process.stderr.write(message + '\n'); process.exit(code); };
const key = `${service} ${op}`;
const cluster = one('cluster');
const idOf = (name) => { const v = one(name) || ''; const m = /^(imageTag|imageDigest)=(.*)$/.exec(v); return m ? { [m[1]]: m[2] } : {}; };

// ---- what this call needs, in IAM terms ----
const needs = [];
const need = (action, resource, extra) => needs.push({ action, resource, cluster, ...extra });
let registerInput;
if (key === 's3 cp') need('s3:PutObject', `arn:aws:s3:::${positional[1].replace(/^s3:\/\//, '')}`);
else if (key === 'codebuild start-build') need('codebuild:StartBuild', lib.arn.project(one('project-name')));
else if (key === 'codebuild batch-get-builds') need('codebuild:BatchGetBuilds', lib.arn.project(String(one('ids')).split(':')[0]));
else if (key === 'ecr get-login-password') need('ecr:GetAuthorizationToken', '*');
else if (key === 'ecr describe-images') need('ecr:DescribeImages', lib.arn.repository(one('repository-name')));
else if (key === 'ecr batch-get-image') need('ecr:BatchGetImage', lib.arn.repository(one('repository-name')));
else if (key === 'ecr put-image') need('ecr:PutImage', lib.arn.repository(one('repository-name')));
else if (key === 'ecr batch-delete-image') need('ecr:BatchDeleteImage', lib.arn.repository(one('repository-name')));
else if (key === 'secretsmanager get-secret-value') need('secretsmanager:GetSecretValue', lib.arn.secret(one('secret-id')));
else if (key === 'ecs describe-services') for (const s of flags.services || []) need('ecs:DescribeServices', lib.arn.service(cluster, s));
else if (key === 'ecs describe-task-definition') need('ecs:DescribeTaskDefinition', '*');
else if (key === 'ecs register-task-definition') {
  registerInput = JSON.parse(one('cli-input-json'));
  need('ecs:RegisterTaskDefinition', '*');
  for (const role of [registerInput.executionRoleArn, registerInput.taskRoleArn]) if (role) need('iam:PassRole', role);
} else if (key === 'ecs run-task') {
  const td = one('task-definition');
  need('ecs:RunTask', td);
  const def = state.taskDefs[td];
  for (const role of def ? [def.executionRoleArn, def.taskRoleArn] : []) if (role) need('iam:PassRole', role);
} else if (key === 'ecs update-service') need('ecs:UpdateService', lib.arn.service(cluster, one('service')));
else if (key === 'ecs list-tasks') need('ecs:ListTasks', '*');
else if (key === 'ecs describe-tasks') for (const t of flags.tasks || []) need('ecs:DescribeTasks', t);
else if (key === 'ecs wait') need(positional[0] === 'services-stable' ? 'ecs:DescribeServices' : 'ecs:DescribeTasks', positional[0] === 'services-stable' ? lib.arn.service(cluster, (flags.services || [])[0]) : (flags.tasks || [])[0]);
else fail(`fake aws: unsupported call ${key}`, 99);

const denied = needs.find((n) => !lib.allowed(process.env.FAKE_ROLE, n));
lib.log({ tool: 'aws', service, op, flags, positional, denied: denied ? denied.action : undefined }, state);
if (denied) fail(`An error occurred (AccessDenied): ${process.env.FAKE_ROLE} is not authorized to perform ${denied.action} on ${denied.resource}`);

const familyOf = (arn) => (/task-definition\/([^:]+):/.exec(arn || '') || [])[1];
const repo = (name) => state.ecr[name] || fail(`repository ${name} not found`);

let result;
if (key === 's3 cp') {
  result = 'upload: ok';
} else if (key === 'codebuild start-build') {
  state.builds = (state.builds || 0) + 1;
  const project = one('project-name');
  const spec = state.codebuild[project] || fail(`project ${project} not found`);
  const id = `${project}:${state.builds}`;
  // The build itself runs under the PROJECT's service role, not the caller's:
  // it reads its source, signs in to the registry and pushes one image.
  const source = one('source-location-override') || spec.source || '';
  const buildNeeds = [
    { action: 's3:GetObject', resource: `arn:aws:s3:::${source}` },
    { action: 'ecr:GetAuthorizationToken', resource: '*' },
    { action: 'ecr:PutImage', resource: lib.arn.repository(spec.repository) },
    ...(spec.alsoReadsSecret ? [{ action: 'secretsmanager:GetSecretValue', resource: lib.arn.secret(spec.alsoReadsSecret) }] : []),
  ];
  const buildDenied = buildNeeds.find((n) => !lib.allowed(spec.serviceRole, n));
  if (spec.serviceRole) lib.log({ tool: 'build', project, serviceRole: spec.serviceRole, needs: buildNeeds.map((n) => `${n.action} ${n.resource}`), denied: buildDenied ? buildDenied.action : undefined }, state);
  state.buildResults = state.buildResults || {};
  state.buildResults[id] = buildDenied ? 'FAILED' : spec.status;
  if (state.buildResults[id] === 'SUCCEEDED') {
    const override = /name=IMAGE_TAG,value=([^,]+)/.exec(one('environment-variables-override') || '');
    const tag = override ? override[1] : spec.defaultTag;
    lib.putTag(state, spec.repository, tag, spec.digest);
  }
  lib.writeState(state);
  result = { build: { id } };
} else if (key === 'codebuild batch-get-builds') {
  result = { builds: [{ buildStatus: (state.buildResults || {})[one('ids')] || state.codebuild[String(one('ids')).split(':')[0]].status }] };
} else if (key === 'ecr get-login-password') {
  result = 'fake-registry-password';
} else if (key === 'ecr describe-images') {
  const r = repo(one('repository-name'));
  const id = idOf('image-ids');
  const digest = id.imageTag ? r.tags[id.imageTag] : r.digests.includes(id.imageDigest) ? id.imageDigest : undefined;
  if (!digest) fail('An error occurred (ImageNotFoundException)');
  result = { imageDetails: [{ imageDigest: digest }] };
} else if (key === 'ecr batch-get-image') {
  const r = repo(one('repository-name'));
  const id = idOf('image-ids');
  const digest = id.imageTag ? r.tags[id.imageTag] : id.imageDigest;
  result = { images: r.digests.includes(digest) ? [{ imageManifest: `manifest-of:${digest}`, imageId: { imageDigest: digest } }] : [] };
} else if (key === 'ecr put-image') {
  const digest = String(one('image-manifest')).replace(/^manifest-of:/, '');
  if (one('image-digest') && one('image-digest') !== digest) fail('An error occurred (ImageDigestDoesNotMatchException)');
  lib.putTag(state, one('repository-name'), one('image-tag'), digest);
  lib.writeState(state);
  result = { image: { imageId: { imageDigest: digest } } };
} else if (key === 'ecr batch-delete-image') {
  const r = repo(one('repository-name'));
  delete r.tags[idOf('image-ids').imageTag];
  lib.writeState(state);
  result = { imageIds: [] };
} else if (key === 'secretsmanager get-secret-value') {
  result = { SecretString: 'FAKE-SECRET-VALUE' };
} else if (key === 'ecs describe-services' && ((state.raw || {}).describeServices || {})[(flags.services || []).join(',')] !== undefined) {
  // a canned (possibly malformed) answer, for the configuration-check tests
  const canned = state.raw.describeServices[(flags.services || []).join(',')];
  if (canned === 'ERROR') fail('An error occurred (ServerException)');
  result = canned;
} else if (key === 'ecs describe-task-definition' && ((state.raw || {}).describeTaskDefinition || {})[one('task-definition')] !== undefined) {
  const canned = state.raw.describeTaskDefinition[one('task-definition')];
  if (canned === 'ERROR') fail('An error occurred (ServerException)');
  result = canned;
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
  // By ARN, or by family name (the family's newest revision).
  let arn = one('task-definition');
  if (!state.taskDefs[arn]) {
    const revisions = Object.keys(state.taskDefs).filter((a) => familyOf(a) === arn).map((a) => Number(a.split(':').pop()));
    if (revisions.length > 0) arn = `${lib.arn.taskDefinitionPrefix}${arn}:${Math.max(...revisions)}`;
  }
  const definition = state.taskDefs[arn];
  if (!definition) fail('task definition not found');
  result = { taskDefinition: { ...definition, taskDefinitionArn: arn } };
} else if (key === 'ecs register-task-definition') {
  if ((state.register || {}).fails) fail('registration failed');
  const family = registerInput.family;
  const revisions = Object.keys(state.taskDefs).filter((a) => familyOf(a) === family).map((a) => Number(a.split(':').pop()));
  const arn = `${lib.arn.taskDefinitionPrefix}${family}:${Math.max(0, ...revisions) + 1}`;
  const stored = { ...registerInput };
  if ((state.register || {}).dropsPin) stored.containerDefinitions = [{ ...stored.containerDefinitions[0], image: stored.containerDefinitions[0].image.replace(/@.*/, ':latest') }];
  state.taskDefs[arn] = stored;
  lib.writeState(state);
  result = { taskDefinition: { taskDefinitionArn: arn } };
} else if (key === 'ecs run-task') {
  const family = familyOf(one('task-definition'));
  const spec = (state.runTask || {})[family] || {};
  const digest = lib.resolveImage(state, state.taskDefs[one('task-definition')].containerDefinitions[0].image);
  state.migrations = state.migrations || {};
  state.migrations[one('task-definition')] = spec.imageDigest || digest;
  lib.writeState(state);
  result = { tasks: spec.startFails ? [] : [{ taskArn: lib.arn.task(cluster, `migrate.${family}.${one('task-definition').split(':').pop()}`) }] };
} else if (key === 'ecs wait') {
  result = '';
} else if (key === 'ecs describe-tasks') {
  result = {
    tasks: (flags.tasks || []).map((arn) => {
      const id = arn.split('/').pop();
      const migrate = /^migrate\.([^.]+)\.(\d+)$/.exec(id);
      if (migrate) {
        const spec = (state.runTask || {})[migrate[1]] || {};
        const td = `${lib.arn.taskDefinitionPrefix}${migrate[1]}:${migrate[2]}`;
        return { taskArn: arn, stoppedReason: 'Essential container in task exited', containers: [{ exitCode: spec.exitCode === undefined ? 0 : spec.exitCode, imageDigest: state.migrations[td] }] };
      }
      const [, svc, index] = /^svc\.([^.]+)\.(\d+)$/.exec(id);
      return { taskArn: arn, containers: [{ imageDigest: state.services[svc].runningDigests[Number(index)] }] };
    }),
  };
} else if (key === 'ecs update-service') {
  const name = one('service');
  const svc = state.services[name];
  if (!svc) fail('service not found');
  if (svc.updateFails) fail('update failed');
  const target = one('task-definition') || svc.taskDefinition;
  if (!svc.circuitBreakerRollsBack) {
    svc.taskDefinition = target;
    if (!svc.rolloutKeepsOldImage) {
      const digest = lib.resolveImage(state, state.taskDefs[target].containerDefinitions[0].image);
      svc.runningDigests = svc.runningDigests.map(() => digest);
    }
  }
  // Things that happen "meanwhile", keyed by the service being rolled.
  const meanwhile = (state.meanwhile || {})[name] || {};
  if (meanwhile.productionTaskRestarts) lib.restartOneProductionTask(state);
  if (meanwhile.tagMoves) lib.putTag(state, meanwhile.tagMoves.repository, meanwhile.tagMoves.tag, meanwhile.tagMoves.digest);
  if (meanwhile.anotherRunRollsDemo) {
    const demo = state.services[meanwhile.anotherRunRollsDemo.service];
    demo.taskDefinition = meanwhile.anotherRunRollsDemo.taskDefinition;
    demo.runningDigests = demo.runningDigests.map(() => meanwhile.anotherRunRollsDemo.digest);
  }
  lib.writeState(state);
  result = { service: { serviceName: name } };
} else if (key === 'ecs list-tasks') {
  const name = one('service-name');
  result = { taskArns: (state.services[name].runningDigests || []).map((_d, i) => lib.arn.task(cluster, `svc.${name}.${i}`)) };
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
