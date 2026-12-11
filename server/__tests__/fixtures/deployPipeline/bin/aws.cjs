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
else if (key === 'ecs describe-tasks') need('ecs:DescribeTasks', '*');
else if (key === 'ecs wait') need(positional[0] === 'services-stable' ? 'ecs:DescribeServices' : 'ecs:DescribeTasks', positional[0] === 'services-stable' ? lib.arn.service(cluster, (flags.services || [])[0]) : '*');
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
  if (spec.status === 'SUCCEEDED') {
    const override = /name=IMAGE_TAG,value=([^,]+)/.exec(one('environment-variables-override') || '');
    const tag = override ? override[1] : spec.defaultTag;
    lib.putTag(state, spec.repository, tag, spec.digest);
  }
  lib.writeState(state);
  result = { build: { id: `${project}:${state.builds}` } };
} else if (key === 'codebuild batch-get-builds') {
  result = { builds: [{ buildStatus: state.codebuild[String(one('ids')).split(':')[0]].status }] };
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
  result = { taskDefinition: { ...definition, taskDefinitionArn: one('task-definition') } };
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
  result = { tasks: spec.startFails ? [] : [{ taskArn: `arn:fake:task/migrate/${one('task-definition')}` }] };
} else if (key === 'ecs wait') {
  result = '';
} else if (key === 'ecs describe-tasks') {
  result = {
    tasks: (flags.tasks || []).map((arn) => {
      const migrate = /^arn:fake:task\/migrate\/(.+)$/.exec(arn);
      if (migrate) {
        const spec = (state.runTask || {})[familyOf(migrate[1])] || {};
        return { taskArn: arn, stoppedReason: 'Essential container in task exited', containers: [{ exitCode: spec.exitCode === undefined ? 0 : spec.exitCode, imageDigest: state.migrations[migrate[1]] }] };
      }
      const [, svc, index] = /^arn:fake:task\/svc\/([^/]+)\/(\d+)$/.exec(arn);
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
  if (meanwhile.anotherRunRollsDemo) {
    const demo = state.services[meanwhile.anotherRunRollsDemo.service];
    demo.taskDefinition = meanwhile.anotherRunRollsDemo.taskDefinition;
    demo.runningDigests = demo.runningDigests.map(() => meanwhile.anotherRunRollsDemo.digest);
  }
  lib.writeState(state);
  result = { service: { serviceName: name } };
} else if (key === 'ecs list-tasks') {
  const name = one('service-name');
  result = { taskArns: (state.services[name].runningDigests || []).map((_d, i) => `arn:fake:task/svc/${name}/${i}`) };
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
