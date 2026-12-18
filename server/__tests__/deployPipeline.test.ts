/**
 * The deploy workflow, run locally against fake `aws`/`curl`/`git`/`skopeo`
 * commands (fixtures/deployPipeline). Nothing here reaches a network, a
 * cloud account or a real database: every call lands in a log this file
 * then reads, together with a snapshot of what a production task starting
 * at that moment would pull.
 *
 * What it pins:
 *  - demo stage off or unset: production deploys exactly as it did before
 *    the stage existed (same commands, same order, same role, same gate)
 *  - demo stage on: one build into a candidate repository; the demo
 *    migration and rollout run on a revision pinned to that digest; nothing
 *    production can pull changes until, behind the production gate, that
 *    exact digest is promoted
 *  - failure, cancellation, mismatch or a stale run promotes nothing, also
 *    when a production task restarts meanwhile
 *  - the build and demo roles cannot write to production; the fakes enforce
 *    the role statements in fixtures/deployPipeline/policies.json
 *  - the manual bypass works only on a manual run and is recorded
 *  - the demo check never posts a sign-in to production and opens no issue
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';
import { runWorkflow, REPO_ROOT, type CallRecord, type RunOptions, type RunResult } from './fixtures/deployPipeline/workflowRunner';

const FIXTURES = path.join(__dirname, 'fixtures', 'deployPipeline');
const BIN = path.join(FIXTURES, 'bin');
const SCRIPTS = path.join(REPO_ROOT, 'scripts', 'deploy');
const WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'deploy.yml');
const BEFORE = path.join(FIXTURES, 'deploy.before.yml');
const HEALTH = path.join(REPO_ROOT, '.github', 'workflows', 'health-check.yml');
const HEALTH_BEFORE = path.join(FIXTURES, 'health-check.before.yml');
const POLICIES = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'policies.json'), 'utf8'));

const SHA = 'c'.repeat(40);
const BUILT = `sha256:${'a'.repeat(64)}`; // what this run builds
const OLD = `sha256:${'0'.repeat(64)}`; // what production pulls before the run
const PREV = `sha256:${'9'.repeat(64)}`; // what demo ran before the run
const OTHER = `sha256:${'e'.repeat(64)}`;
const doc = yaml.load(fs.readFileSync(WORKFLOW, 'utf8')) as any;
const E = doc.env as Record<string, string>;
const PROD = E.PROD_URL;
const DEMO = E.DEMO_URL;
const ACCOUNT = '773320320189';
const TD = `arn:aws:ecs:us-east-1:${ACCOUNT}:task-definition/`;
const PROD_TD = `${TD}therapybill-app:7`;
const DEMO_TD = `${TD}${E.DEMO_TASK_FAMILY}:3`;
const PINNED_TD = `${TD}${E.DEMO_TASK_FAMILY}:4`;
// The demo migration runs on its own task definition, with its own login.
const MIGRATE_TD = `${TD}${E.DEMO_MIGRATION_TASK_FAMILY}:1`;
const PINNED_MIGRATE_TD = `${TD}${E.DEMO_MIGRATION_TASK_FAMILY}:2`;
const MIGRATION_SECRET = `arn:aws:secretsmanager:us-east-1:773320320189:secret:${E.DEMO_MIGRATION_SECRET_NAME}-AbCdEf`;
const PROD_SVC = 'therapybill-service';
const DEMO_SVC = E.DEMO_ECS_SERVICE;
const CAND = E.CANDIDATE_ECR_REPOSITORY;
const PRODREPO = E.ECR_REPOSITORY;
const BUILD_ROLE = E.BUILD_ROLE_ARN.split('/').pop()!;
const DEMO_ROLE = E.DEMO_DEPLOY_ROLE_ARN.split('/').pop()!;
const PROMOTE_ROLE = E.PROMOTE_ROLE_ARN.split('/').pop()!;
const PROD_ROLE = E.ROLE_ARN.split('/').pop()!;
const VERIFY_ROLE = E.VERIFY_ROLE_ARN.split('/').pop()!;
const CODEBUILD_ROLE = 'therapybill-codebuild-candidate-role';
const role = (name: string) => `arn:aws:iam::${ACCOUNT}:role/${name}`;
const demoSecret = (name: string) => `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:${E.DEMO_SECRET_PREFIX}${name}-AbCdEf`;
const prodSecret = (name: string) => `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:therapybill/${name}-AbCdEf`;

const patients = (n: number) => Array.from({ length: n }, (_v, i) => ({ id: i + 1 }));
const INDEX = '<html><body><div id="root"></div><script src="/assets/index-abc.js"></script></body></html>';

/** A healthy fake world: production on an old image, demo on an earlier candidate. */
function world() {
  return {
    codebuild: {
      'therapybill-build': { status: 'SUCCEEDED', digest: BUILT, repository: PRODREPO, defaultTag: 'latest' },
      // the candidate project runs under its own service role, enforced by the fake
      [E.CANDIDATE_CODEBUILD_PROJECT]: { status: 'SUCCEEDED', digest: BUILT, repository: CAND, serviceRole: CODEBUILD_ROLE } as Record<string, any>,
    } as Record<string, any>,
    ecr: {
      [PRODREPO]: { tags: { latest: OLD } as Record<string, string>, digests: [OLD] },
      [CAND]: { tags: {} as Record<string, string>, digests: [PREV] },
    } as Record<string, any>,
    builds: 0,
    services: {
      [PROD_SVC]: {
        taskDefinition: PROD_TD,
        networkConfiguration: { awsvpcConfiguration: { subnets: ['subnet-a', 'subnet-b'], securityGroups: ['sg-prod-app'], assignPublicIp: 'DISABLED' } },
        runningDigests: [OLD, OLD],
      },
      [DEMO_SVC]: {
        taskDefinition: DEMO_TD,
        networkConfiguration: { awsvpcConfiguration: { subnets: ['subnet-a', 'subnet-b'], securityGroups: ['sg-demo-app'], assignPublicIp: 'DISABLED' } },
        runningDigests: [PREV],
      },
    } as Record<string, any>,
    taskDefs: {
      [PROD_TD]: {
        family: 'therapybill-app',
        executionRoleArn: role('therapybill-ecs-execution-role'),
        taskRoleArn: role('therapybill-ecs-task-role'),
        containerDefinitions: [{
          name: 'therapybill-app', image: `${E.PROD_IMAGE_REPOSITORY_URI}:latest`,
          environment: [{ name: 'NODE_ENV', value: 'production' }, { name: 'DEMO_LOGIN_ENABLED', value: 'false' }],
          secrets: [{ name: 'DATABASE_URL', valueFrom: prodSecret('database-url') }],
        }],
      },
      [DEMO_TD]: {
        family: E.DEMO_TASK_FAMILY,
        revision: 3,
        status: 'ACTIVE',
        executionRoleArn: role(E.DEMO_EXECUTION_ROLE),
        taskRoleArn: role(E.DEMO_TASK_ROLE),
        containerDefinitions: [{
          name: 'therapybill-demo-app',
          image: `${E.CANDIDATE_IMAGE_REPOSITORY_URI}@${PREV}`,
          environment: [{ name: 'DEMO_ENVIRONMENT', value: 'true' }, { name: 'DEMO_DATABASE_HOST', value: 'demo-db.invalid' }],
          secrets: [{ name: 'DATABASE_URL', valueFrom: demoSecret('database-url') }, { name: 'SESSION_SECRET', valueFrom: demoSecret('session-secret') }],
        }],
      },
      [MIGRATE_TD]: {
        family: E.DEMO_MIGRATION_TASK_FAMILY,
        revision: 1,
        status: 'ACTIVE',
        executionRoleArn: role(E.DEMO_MIGRATION_EXECUTION_ROLE),
        containerDefinitions: [{
          name: 'therapybill-demo-migrate',
          image: `${E.CANDIDATE_IMAGE_REPOSITORY_URI}@${PREV}`,
          environment: [
            { name: 'DEMO_ENVIRONMENT', value: 'true' },
            { name: 'DEMO_DATABASE_HOST', value: 'demo-db.invalid' },
            { name: 'DEMO_RUNTIME_DATABASE_ROLE', value: 'therapybill_demo_app' },
          ],
          secrets: [{ name: 'DATABASE_URL', valueFrom: MIGRATION_SECRET }],
        }],
      },
    } as Record<string, any>,
    runTask: {} as Record<string, any>,
    register: {} as Record<string, any>,
    copy: {} as Record<string, any>,
    meanwhile: {} as Record<string, any>,
    raw: {} as Record<string, any>,
    http: {
      [`GET ${PROD}/api/health`]: { status: 200, body: { status: 'healthy', release: SHA, environment: 'production', demo: false } },
      [`GET ${PROD}/`]: { status: 200, body: INDEX },
      [`GET ${PROD}/login`]: { status: 200, body: INDEX },
      [`GET ${PROD}/api/auth/user`]: { status: 401, body: {} },
      [`GET ${PROD}/assets/index-abc.js`]: { status: 200, body: 'js' },
      [`GET ${PROD}/api/health/data`]: { status: 200, body: { ok: true } },
      [`POST ${PROD}/api/demo-login`]: { status: 404, body: {} },
      [`GET ${DEMO}/api/health`]: { status: 200, body: { status: 'healthy', release: SHA, environment: 'demo', demo: true, demoTraffic: 'open' } },
      [`GET ${DEMO}/`]: { status: 200, body: INDEX },
      [`GET ${DEMO}/api/auth/user`]: { status: 401, body: {} },
      [`GET ${DEMO}/api/health/data`]: { status: 503, body: { ok: false, checks: { icd10Catalog: { ok: true }, cptCatalog: { ok: true }, stediConfigured: { ok: false } } } },
      [`POST ${DEMO}/api/demo-login`]: { status: 200, body: { user: { id: 'demo-user' } } },
      [`GET ${DEMO}/api/patients`]: { status: 200, body: patients(6) },
    } as Record<string, any>,
  };
}
type World = ReturnType<typeof world>;

const run = (o: Partial<RunOptions> & { state?: World } = {}) =>
  runWorkflow({ workflow: WORKFLOW, stub: { verify: 'success' }, state: world(), sha: SHA, ...o });
const ENABLED = { DEMO_DEPLOY_ENABLED: 'true' };

const sig = (c: CallRecord) => (c.tool === 'build' ? `build ${c.serviceRole}` : c.tool === 'aws' ? `aws ${c.service} ${c.op} ${JSON.stringify(c.flags)}` : `${c.tool} ${c.method} ${c.url}`);
const touchesDemoOrCandidate = (c: CallRecord) => /demo|candidate/.test(JSON.stringify({ ...c, role: null }));
const WRITES = ['cp', 'start-build', 'register-task-definition', 'run-task', 'update-service', 'put-image'];
const writes = (calls: CallRecord[]) => calls.filter((c) => c.tool === 'skopeo' || (c.tool === 'aws' && WRITES.includes(c.op!)));
const label = (c: CallRecord) =>
  c.tool === 'skopeo' ? `${c.job}:copy` : `${c.job}:${c.op}:${c.flags?.service?.[0] ?? c.flags?.['task-definition']?.[0] ?? c.flags?.['repository-name']?.[0] ?? c.flags?.['project-name']?.[0] ?? ''}`;

/** Nothing production runs, pulls or is configured with has changed. */
function productionUntouched(r: RunResult) {
  expect(r.calls.filter((c) => c.job === 'deploy')).toEqual([]);
  expect(r.calls.filter((c) => c.role === PROMOTE_ROLE || c.role === PROD_ROLE || c.role === VERIFY_ROLE)).toEqual([]);
  const s = r.finalState;
  expect(s.ecr[PRODREPO]).toEqual({ tags: { latest: OLD }, digests: [OLD] });
  expect(s.services[PROD_SVC].taskDefinition).toBe(PROD_TD);
  expect(s.services[PROD_SVC].runningDigests).toEqual([OLD, OLD]);
  expect(s.taskDefs[PROD_TD]).toEqual(world().taskDefs[PROD_TD]);
  expect(Object.keys(s.taskDefs).filter((a) => a.includes('/therapybill-app:'))).toEqual([PROD_TD]);
  for (const c of r.calls) if (c.tool !== 'curl') expect(c.productionWouldPull).toBe(OLD);
}

describe('demo stage off or unset: production-only, unchanged', () => {
  const before = runWorkflow({ workflow: BEFORE, stub: { verify: 'success' }, state: world(), sha: SHA });

  it('the fixture of the previous workflow deploys production (sanity)', () => {
    expect(before.jobs.deploy.result).toBe('success');
    expect(writes(before.calls).map((c) => c.op)).toEqual(['cp', 'start-build', 'run-task', 'update-service']);
  });

  for (const [name, vars] of [
    ['unset', {}],
    ['empty', { DEMO_DEPLOY_ENABLED: '' }],
    ['false', { DEMO_DEPLOY_ENABLED: 'false' }],
    ['TRUE (wrong case)', { DEMO_DEPLOY_ENABLED: 'TRUE' }],
    ['1', { DEMO_DEPLOY_ENABLED: '1' }],
    ['yes', { DEMO_DEPLOY_ENABLED: 'yes' }],
    ['" true" (padded)', { DEMO_DEPLOY_ENABLED: ' true' }],
  ] as const) {
    it(`DEMO_DEPLOY_ENABLED ${name}: same commands in the same order as before, with the same single role`, () => {
      const r = run({ vars: { ...vars } });
      expect(r.jobs.plan.outputs).toEqual({ demo: 'false', demo_enabled: 'false', skip_demo_used: 'false' });
      expect(r.jobs.build.result).toBe('skipped');
      expect(r.jobs['deploy-demo'].result).toBe('skipped');
      expect(r.jobs.deploy.result).toBe('success');
      expect(r.jobs.deploy.environment).toBe('production');
      expect(r.jobs.deploy.roles).toEqual([PROD_ROLE]);
      expect(r.calls.map(sig)).toEqual(before.calls.map(sig));
      expect(r.calls.filter(touchesDemoOrCandidate)).toEqual([]);
      expect(r.calls.every((c) => c.job === 'deploy')).toBe(true);
      expect(r.finalState).toEqual(before.finalState);
    });
  }

  it('every production step of the previous workflow is still there, byte for byte, in the same order', () => {
    const was = (yaml.load(fs.readFileSync(BEFORE, 'utf8')) as any).jobs.deploy;
    const now = doc.jobs.deploy;
    const strip = (s: any) => ({ name: s.name, id: s.id, uses: s.uses, with: s.with, run: s.run, env: s.env });
    const kept = now.steps.filter((s: any) => was.steps.some((w: any) => w.name === s.name));
    expect(kept.map(strip)).toEqual(was.steps.map(strip));
    expect(now.environment).toBe(was.environment);
    expect(now['timeout-minutes']).toBe(was['timeout-minutes']);
    // Steps added for the demo stage run only when it is on (or record the bypass).
    const added = now.steps.filter((s: any) => !was.steps.some((w: any) => w.name === s.name));
    for (const s of added) expect(String(s.if)).toMatch(/^needs\.plan\.outputs\.(demo == 'true'|skip_demo_used == 'true')$/);
    // The only condition added to an existing step switches off the in-job build when the stage is on.
    const conditioned = kept.filter((k: any) => k.if !== undefined);
    expect(conditioned.map((s: any) => s.name)).toEqual(['Build source.zip with embedded SHA', 'Upload to S3', 'Trigger CodeBuild and wait']);
    for (const s of conditioned) expect(s.if).toBe("needs.plan.outputs.demo != 'true'");
  });

  it('production\'s build spec is untouched and the candidate build spec cannot write to the production repository', () => {
    const candidate = fs.readFileSync(path.join(REPO_ROOT, 'buildspec.candidate.yml'), 'utf8');
    const pushes = candidate.split('\n').filter((l) => /docker push|docker tag .*\$ECR_REPO/.test(l));
    expect(pushes.length).toBeGreaterThan(0);
    for (const l of pushes) expect(l).toContain('$ECR_REPO:$IMAGE_TAG');
    expect((yaml.load(candidate) as any).env.variables.ECR_REPO).toBe(E.CANDIDATE_IMAGE_REPOSITORY_URI);
    // every registry path names the candidate repository; the production tag is never written
    const registryPaths = candidate.match(/amazonaws\.com\/[A-Za-z0-9_-]+/g) ?? [];
    expect(registryPaths.length).toBeGreaterThan(0);
    for (const p of registryPaths) expect(p.endsWith('/therapybill-app-candidate')).toBe(true);
    expect(candidate).not.toContain(':latest');
    expect(candidate).not.toContain(':migrate');
    // it reads no secret and uploads nothing but the candidate image
    for (const word of ['secretsmanager', 'get-secret-value', 'SENTRY_AUTH_TOKEN', 'sentry-cli', 'sourcemap', 'npm install', 'ssm ', 'curl ', 'aws s3']) expect(candidate).not.toContain(word);
    const awsCalls = candidate.split('\n').filter((l) => /\baws\s/.test(l) && !l.trim().startsWith('#'));
    expect(awsCalls.length).toBe(1);
    expect(awsCalls[0]).toContain('aws ecr get-login-password');
    // production's own build spec is byte-identical to main's
    expect(fs.readFileSync(path.join(REPO_ROOT, 'buildspec.yml'), 'utf8')).toBe(fs.readFileSync(path.join(FIXTURES, 'buildspec.before.yml'), 'utf8'));
  });

  it('triggers, concurrency and permissions are unchanged; the only new input is skip_demo, off by default', () => {
    const was = yaml.load(fs.readFileSync(BEFORE, 'utf8')) as any;
    const on = (d: any) => d.on ?? d.true;
    expect(on(doc).push).toEqual(on(was).push);
    expect(doc.concurrency).toEqual(was.concurrency);
    expect(doc.permissions).toEqual(was.permissions);
    const { skip_demo, ...rest } = on(doc).workflow_dispatch.inputs;
    expect(rest).toEqual(on(was).workflow_dispatch.inputs);
    expect(skip_demo).toMatchObject({ type: 'boolean', default: false, required: false });
    for (const [k, v] of Object.entries(was.env)) expect(doc.env[k]).toBe(v);
  });

  it('a failed verify job stops everything, as before', () => {
    const r = run({ stub: { verify: 'failure' } });
    expect(r.jobs.deploy.result).toBe('skipped');
    expect(r.calls).toEqual([]);
  });
});

describe('demo stage on: one candidate build, pinned on demo, then exactly that digest promoted', () => {
  const r = run({ vars: ENABLED });

  it('all jobs succeed; each uses its own role; production still goes through its environment gate', () => {
    expect(Object.fromEntries(Object.entries(r.jobs).map(([k, v]) => [k, v.result]))).toEqual({
      verify: 'success', plan: 'success', build: 'success', 'deploy-demo': 'success', deploy: 'success',
    });
    expect(r.jobs.build.roles).toEqual([BUILD_ROLE]);
    expect(r.jobs['deploy-demo'].roles).toEqual([DEMO_ROLE]);
    expect(r.jobs.deploy.roles).toEqual([PROMOTE_ROLE, PROD_ROLE, VERIFY_ROLE]);
    expect(r.jobs.deploy.environment).toBe('production');
    expect(r.jobs.build.environment).toBeUndefined();
    expect(r.jobs['deploy-demo'].environment).toBeUndefined();
    expect(r.jobs.build.outputs).toEqual({ sha: SHA, digest: BUILT });
    expect(r.jobs['deploy-demo'].outputs).toEqual({ task_definition: PINNED_TD });
    expect(r.calls.filter((c) => c.denied)).toEqual([]); // the proposed role statements are sufficient
  });

  it('the image is built once, by the candidate project, into the candidate repository under a per-run tag', () => {
    const builds = r.calls.filter((c) => c.op === 'start-build');
    expect(builds.length).toBe(1);
    expect(builds[0].job).toBe('build');
    expect(builds[0].flags!['project-name']).toEqual([E.CANDIDATE_CODEBUILD_PROJECT]);
    const tag = `c-${SHA}-4242-1`;
    expect(builds[0].flags!['environment-variables-override']).toEqual([`name=IMAGE_TAG,value=${tag},type=PLAINTEXT`]);
    expect(builds[0].flags!['source-location-override']).toEqual([`${E.S3_BUCKET}/candidates/${tag}.zip`]);
    const uploads = r.calls.filter((c) => c.op === 'cp');
    expect(uploads.map((c) => c.positional![1])).toEqual([`s3://${E.S3_BUCKET}/candidates/${tag}.zip`]);
    expect(r.finalState.ecr[CAND].tags[tag]).toBe(BUILT);
    expect(r.calls.filter((c) => c.job === 'deploy' && ['cp', 'start-build', 'batch-get-builds'].includes(c.op!))).toEqual([]);
  });

  it('order of every write: candidate build, pin, demo push, demo rollout; then, in the production job, copy, repoint, production push, production rollout', () => {
    expect(writes(r.calls).map(label)).toEqual([
      'build:cp:',
      `build:start-build:${E.CANDIDATE_CODEBUILD_PROJECT}`,
      'deploy-demo:register-task-definition:',
      'deploy-demo:register-task-definition:',
      `deploy-demo:run-task:${PINNED_MIGRATE_TD}`,
      `deploy-demo:update-service:${DEMO_SVC}`,
      'deploy:copy',
      `deploy:put-image:${PRODREPO}`,
      `deploy:run-task:${PROD_TD}`,
      `deploy:update-service:${PROD_SVC}`,
    ]);
  });

  it('the image is pinned by digest BEFORE the demo migration task and the demo rollout start', () => {
    const register = r.calls.find((c) => c.op === 'register-task-definition')!;
    const input = JSON.parse(register.flags!['cli-input-json'][0]);
    expect(input.family).toBe(E.DEMO_TASK_FAMILY);
    expect(input.containerDefinitions[0].image).toBe(`${E.CANDIDATE_IMAGE_REPOSITORY_URI}@${BUILT}`);
    expect(input.executionRoleArn).toBe(role(E.DEMO_EXECUTION_ROLE));
    expect(input.taskRoleArn).toBe(role(E.DEMO_TASK_ROLE));
    // everything else is carried over from the revision demo was on
    const { image: _i, ...restNow } = input.containerDefinitions[0];
    const { image: _j, ...restWas } = world().taskDefs[DEMO_TD].containerDefinitions[0];
    expect(restNow).toEqual(restWas);
    for (const k of ['taskDefinitionArn', 'revision', 'status']) expect(input[k]).toBeUndefined();

    const order = r.calls.map((c) => c.op);
    expect(order.indexOf('register-task-definition')).toBeLessThan(order.indexOf('run-task'));
    const migrate = r.calls.find((c) => c.job === 'deploy-demo' && c.op === 'run-task')!;
    // The migration runs on the pinned MIGRATION revision, never on the application's.
    expect(migrate.flags!['task-definition']).toEqual([PINNED_MIGRATE_TD]);
    const registered = r.calls.filter((c) => c.op === 'register-task-definition').map((c) => JSON.parse(c.flags!['cli-input-json'][0]));
    expect(registered.map((d) => d.family)).toEqual([E.DEMO_TASK_FAMILY, E.DEMO_MIGRATION_TASK_FAMILY]);
    const migration = registered[1];
    expect(migration.containerDefinitions[0].image).toBe(`${E.CANDIDATE_IMAGE_REPOSITORY_URI}@${BUILT}`);
    expect(migration.executionRoleArn).toBe(role(E.DEMO_MIGRATION_EXECUTION_ROLE));
    expect(migration.taskRoleArn).toBeUndefined();
    expect(migration.containerDefinitions[0].secrets).toEqual([{ name: 'DATABASE_URL', valueFrom: MIGRATION_SECRET }]);
    // The application revision carries no reference to the migration login.
    expect(JSON.stringify(registered[0])).not.toContain('migration-database-url');
    expect(JSON.stringify(r.finalState.taskDefs[r.finalState.services[DEMO_SVC].taskDefinition])).not.toContain('migration-database-url');
    const rollout = r.calls.find((c) => c.job === 'deploy-demo' && c.op === 'update-service')!;
    expect(rollout.flags!['task-definition']).toEqual([PINNED_TD]);
    expect(rollout.flags!['force-new-deployment']).toBeUndefined();
    expect(r.finalState.migrations[PINNED_MIGRATE_TD]).toBe(BUILT);
    expect(r.finalState.migrations[PINNED_TD]).toBeUndefined();
    expect(r.finalState.services[DEMO_SVC].taskDefinition).toBe(PINNED_TD);
  });

  it('the demo schema push runs the guarded command with the demo network settings; production\'s is unchanged', () => {
    const demo = r.calls.find((c) => c.job === 'deploy-demo' && c.op === 'run-task')!;
    const overrides = JSON.parse(demo.flags!.overrides[0]);
    expect(overrides.containerOverrides[0].command).toEqual(['sh', '-c', 'npm run db:migrate:demo']);
    expect(overrides.containerOverrides[0].name).toBe('therapybill-demo-migrate');
    // That command is: check, push, then reference data and grants; each only after the one before.
    const scripts = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).scripts;
    // One process each, so one run ID and one database lock cover every phase.
    expect(scripts['db:migrate:demo']).toBe('node dist/demoMigrate.js');
    expect(scripts['db:push:demo']).toBe('node dist/demoMigrationGuard.js --push');
    expect(JSON.parse(demo.flags!['network-configuration'][0]).awsvpcConfiguration.securityGroups).toEqual(['sg-demo-app']);
    const prod = r.calls.find((c) => c.job === 'deploy' && c.op === 'run-task')!;
    expect(JSON.parse(prod.flags!.overrides[0]).containerOverrides[0].command[2]).toBe('node -e "$SOAP_DRAFT_DEDUPE_JS" && npm run db:push -- --force');
    expect(JSON.parse(prod.flags!['network-configuration'][0]).awsvpcConfiguration.securityGroups).toEqual(['sg-prod-app']);
  });

  it('nothing production can pull or run changes before the promotion step, which runs under the gated role', () => {
    const repoint = r.calls.findIndex((c) => c.op === 'put-image');
    expect(repoint).toBeGreaterThan(0);
    r.calls.forEach((c, i) => {
      if (c.tool === 'curl') return;
      // each entry records what production would pull just BEFORE that call
      expect(c.productionWouldPull).toBe(i <= repoint ? OLD : BUILT);
      expect(c.productionTaskDefinition).toBe(PROD_TD);
    });
    for (const c of r.calls.filter((x) => x.job === 'build' || x.job === 'deploy-demo')) expect([BUILD_ROLE, DEMO_ROLE]).toContain(c.role);
    expect(r.calls[repoint]).toMatchObject({ job: 'deploy', role: PROMOTE_ROLE });
  });

  it('what is promoted is exactly the digest that was built, migrated with, rolled to demo and smoke-tested', () => {
    const copy = r.calls.find((c) => c.tool === 'skopeo')!;
    expect(copy).toMatchObject({ src: `${E.CANDIDATE_IMAGE_REPOSITORY_URI}@${BUILT}`, dest: `${E.PROD_IMAGE_REPOSITORY_URI}:release-${SHA}`, preserve: true, role: PROMOTE_ROLE });
    const put = r.calls.find((c) => c.op === 'put-image')!;
    expect(put.flags).toMatchObject({ 'repository-name': [PRODREPO], 'image-tag': ['latest'], 'image-digest': [BUILT], 'image-manifest': [`manifest-of:${BUILT}`] });
    const s = r.finalState;
    expect(s.ecr[PRODREPO].tags).toEqual({ latest: BUILT, [`release-${SHA}`]: BUILT });
    expect(s.migrations[PINNED_MIGRATE_TD]).toBe(BUILT);
    expect(s.services[DEMO_SVC].runningDigests).toEqual([BUILT]);
    expect(s.services[PROD_SVC].runningDigests).toEqual([BUILT, BUILT]);
    expect(r.summary).toContain(`| Tested and promoted image | ${BUILT} |`);
    expect(r.summary).toContain(`| Previous production image | ${OLD} |`); // the rollback target is on record
    expect(r.jobs.deploy.result).toBe('success');
  });

  it('production\'s task definition is never registered, replaced or selected by revision', () => {
    const registered = r.calls.filter((c) => c.op === 'register-task-definition').map((c) => JSON.parse(c.flags!['cli-input-json'][0]).family);
    expect(registered).toEqual([E.DEMO_TASK_FAMILY, E.DEMO_MIGRATION_TASK_FAMILY]);
    const prodRoll = r.calls.find((c) => c.op === 'update-service' && c.flags!.service[0] === PROD_SVC)!;
    expect(prodRoll.flags!['task-definition']).toBeUndefined();
    expect(prodRoll.flags!['force-new-deployment']).toBeDefined();
    expect(r.finalState.services[PROD_SVC].taskDefinition).toBe(PROD_TD);
    expect(r.finalState.taskDefs[PROD_TD]).toEqual(world().taskDefs[PROD_TD]);
  });

  it('the demo smoke test only reads: no sign-in anywhere, one GET of production health, no AI route', () => {
    const smoke = r.calls.filter((c) => c.job === 'deploy-demo' && c.tool === 'curl').map((c) => `${c.method} ${c.url}`);
    expect(smoke).toEqual([
      `GET ${DEMO}/api/health`, `GET ${DEMO}/`, `GET ${DEMO}/api/auth/user`, `GET ${DEMO}/api/health/data`, `GET ${PROD}/api/health`,
    ]);
    expect(r.calls.filter((c) => c.tool === 'curl' && c.method !== 'GET')).toEqual([]);
    expect(r.calls.filter((c) => c.tool === 'curl' && /assistant|ai\/|soap|generate|demo-login/i.test(c.url!))).toEqual([]);
    expect(r.output).toContain('· signed-in checks: off');
  });

  it('a re-run after promotion copies nothing and still ends on the tested digest', () => {
    const state = world();
    state.ecr[PRODREPO] = { tags: { latest: BUILT }, digests: [OLD, BUILT] };
    const again = run({ vars: ENABLED, state });
    expect(again.jobs.deploy.result).toBe('success');
    expect(again.calls.filter((c) => c.tool === 'skopeo' || c.op === 'put-image')).toEqual([]);
    expect(again.output).toContain('Production already pulls the tested image');
  });
});

describe('a failed or cancelled demo stage promotes nothing', () => {
  const healthBody = (w: World) => w.http[`GET ${DEMO}/api/health`].body;
  const prodEnv = (w: World) => w.taskDefs[PROD_TD].containerDefinitions[0].environment;
  const cases: Array<[string, (w: World) => void, RegExp, Record<string, string>?]> = [
    ['the image build fails', (w) => { w.codebuild[E.CANDIDATE_CODEBUILD_PROJECT].status = 'FAILED'; }, /image build did not succeed/],
    ['the pinned revision cannot be registered', (w) => { w.register.fails = true; }, /could not be registered/],
    ['the registered revision is not pinned to the built digest', (w) => { w.register.dropsPin = true; }, /not pinned to the built image/],
    ['the demo schema push exits non-zero (its own check refused the database)', (w) => { w.runTask[E.DEMO_MIGRATION_TASK_FAMILY] = { exitCode: 1 }; }, /demo migration failed or was refused/],
    ['the demo schema push ran on a different image', (w) => { w.runTask[E.DEMO_MIGRATION_TASK_FAMILY] = { imageDigest: OTHER }; }, /image other than the one this run built/],
    ['the demo schema push task does not start', (w) => { w.runTask[E.DEMO_MIGRATION_TASK_FAMILY] = { startFails: true }; }, /did not start/],
    ['the demo rollout fails', (w) => { w.services[DEMO_SVC].updateFails = true; }, /update failed/],
    ['the demo rollout is rolled back by the service', (w) => { w.services[DEMO_SVC].circuitBreakerRollsBack = true; }, /did not stay on the pinned revision/],
    ['the demo service ends up on another image', (w) => { w.services[DEMO_SVC].rolloutKeepsOldImage = true; }, /not running only the image this run verified/],
    ['demo reports a different commit', (w) => { healthBody(w).release = 'd'.repeat(40); }, /✗ does not run the commit this run built/],
    ['demo reports an unknown commit', (w) => { healthBody(w).release = 'unknown'; }, /✗ does not run the commit this run built/],
    ['demo does not report itself as the demo environment', (w) => { Object.assign(healthBody(w), { environment: 'production', demo: false }); }, /✗ does not report itself as the demo environment/],
    ['demo traffic is not open for this build', (w) => { Object.assign(healthBody(w), { demoTraffic: 'closed' }); }, /✗ traffic is not open for this build/],
    ['demo does not report the traffic field at all (an older task)', (w) => { delete healthBody(w).demoTraffic; }, /✗ traffic is not open for this build/],
    ['demo is unhealthy', (w) => { w.http[`GET ${DEMO}/api/health`] = { status: 503, body: { status: 'degraded', release: SHA, environment: 'demo', demo: true } }; }, /✗ health/],
    ['demo is unreachable', (w) => { for (const k of Object.keys(w.http)) if (k.includes(DEMO)) w.http[k] = { transportError: true }; }, /✗ health/],
    ['demo has a payer connection configured', (w) => { w.http[`GET ${DEMO}/api/health/data`].body.checks.stediConfigured.ok = true; }, /payer connection appears to be configured/],
    ['demo is missing its reference catalogs', (w) => { w.http[`GET ${DEMO}/api/health/data`].body.checks.cptCatalog.ok = false; }, /reference catalogs missing/],
    ['production reports itself as the demo environment', (w) => { w.http[`GET ${PROD}/api/health`].body.demo = true; }, /production does not report that it is not the demo environment/],
    ['production configuration enables the sample sign-in', (w) => { prodEnv(w)[1].value = 'true'; }, /Production configuration enables a demo-only switch/],
    ['(signed-in checks on) the sample sign-in fails', (w) => { w.http[`POST ${DEMO}/api/demo-login`] = { status: 500, body: {} }; }, /✗ sample account sign-in/, { DEMO_SIGNED_IN_SMOKE_ENABLED: 'true' }],
    ['(signed-in checks on) too little sample data', (w) => { w.http[`GET ${DEMO}/api/patients`].body = patients(5); }, /✗ sample data missing/, { DEMO_SIGNED_IN_SMOKE_ENABLED: 'true' }],
  ];
  for (const [name, breakIt, message, extraVars] of cases) {
    it(name, () => {
      const state = world();
      breakIt(state);
      const r = run({ vars: { ...ENABLED, ...(extraVars ?? {}) }, state, env: { SMOKE_RETRIES: '2' } });
      expect(r.output).toMatch(message);
      expect([r.jobs.build.result, r.jobs['deploy-demo'].result]).toContain('failure');
      expect(r.jobs.deploy.result).toBe('skipped');
      // production config changes in the fixture aside, nothing production pulls, runs or is configured with moved
      if (!name.startsWith('production configuration')) productionUntouched(r);
      else {
        // refused before the demo job registers, starts or rolls anything, and before any request
        expect(r.calls.filter((c) => c.job === 'deploy' || c.tool === 'curl' || (c.job === 'deploy-demo' && writes([c]).length > 0))).toEqual([]);
        expect(r.finalState.ecr[PRODREPO].tags).toEqual({ latest: OLD });
      }
    });
  }

  for (const job of ['build', 'deploy-demo']) {
    it(`the run is cancelled after ${job}: production does not start and nothing is promoted`, () => {
      const r = run({ vars: ENABLED, cancelAfter: job });
      expect(r.jobs[job].result).toBe('success');
      expect(r.jobs.deploy.result).toBe('skipped');
      productionUntouched(r);
    });
  }

  it('a production task that restarts while the demo stage is pending starts on the image production already had', () => {
    const state = world();
    state.meanwhile[DEMO_SVC] = { productionTaskRestarts: true }; // while demo is rolling
    const cancelled = run({ vars: ENABLED, state, cancelAfter: 'deploy-demo' });
    expect(cancelled.jobs['deploy-demo'].result).toBe('success'); // the candidate exists, is pinned and running on demo
    expect(cancelled.finalState.ecr[CAND].digests).toContain(BUILT);
    expect(cancelled.finalState.productionRestarts).toBe(1);
    productionUntouched(cancelled); // includes: both production tasks still on the old digest

    const failing = world();
    failing.meanwhile[DEMO_SVC] = { productionTaskRestarts: true };
    failing.http[`GET ${DEMO}/api/health`].body.release = 'unknown';
    const failed = run({ vars: ENABLED, state: failing, env: { SMOKE_RETRIES: '1' } });
    expect(failed.finalState.productionRestarts).toBe(1);
    productionUntouched(failed);
  });

  it('a skipped (rather than failed) demo job does not count as a pass when the stage is on', () => {
    const cond = String(doc.jobs.deploy.if);
    expect(cond).toContain('!cancelled()');
    expect(cond).toContain("needs.plan.result == 'success'");
    expect(cond).toContain("needs.plan.outputs.demo == 'true' && needs.build.result == 'success' && needs.deploy-demo.result == 'success'");
    expect(cond).toContain("needs.plan.outputs.demo == 'false' && needs.build.result == 'skipped' && needs.deploy-demo.result == 'skipped'");
    expect(doc.jobs.deploy.needs).toEqual(['verify', 'plan', 'build', 'deploy-demo']);
    expect(doc.jobs['deploy-demo'].needs).toEqual(['plan', 'build']);
    expect(doc.jobs.build.if).toBe("needs.plan.outputs.demo == 'true'");
    expect(doc.jobs['deploy-demo'].if).toBe("needs.plan.outputs.demo == 'true'");
    for (const job of ['plan', 'build', 'deploy-demo']) expect(doc.jobs[job]['continue-on-error']).toBeUndefined();
  });
});

describe('the demo schema push is refused before anything is registered or started unless it is aimed at the demo', () => {
  const demoTd = (w: World) => w.taskDefs[DEMO_TD];
  const container = (w: World) => demoTd(w).containerDefinitions[0];
  const migrateTd = (w: World) => w.taskDefs[MIGRATE_TD] as any;
  const cases: Array<[string, (w: World) => void, RegExp]> = [
    ['the demo service runs the production task definition', (w) => { w.services[DEMO_SVC].taskDefinition = PROD_TD; }, /does not run the demo task definition/],
    ['DATABASE_URL comes from the production secret', (w) => { container(w).secrets[0].valueFrom = prodSecret('database-url'); }, /secrets from outside the demo prefix: DATABASE_URL/],
    ['another secret comes from outside the demo prefix', (w) => { container(w).secrets.push({ name: 'STEDI_API_KEY', valueFrom: prodSecret('stedi-api-key') }); }, /outside the demo prefix: STEDI_API_KEY/],
    ['a secret name merely contains the demo prefix later in its path', (w) => { container(w).secrets[0].valueFrom = `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:therapybill/x-${E.DEMO_SECRET_PREFIX}database-url`; }, /outside the demo prefix/],
    ['there is no DATABASE_URL secret', (w) => { container(w).secrets.shift(); }, /no DATABASE_URL secret/],
    ['DATABASE_URL is a plain variable', (w) => { container(w).environment.push({ name: 'DATABASE_URL', value: 'postgres://elsewhere.invalid/db' }); }, /DATABASE_URL as a plain variable/],
    ['the demo switch is not set', (w) => { container(w).environment[0].value = 'false'; }, /does not set DEMO_ENVIRONMENT=true/],
    ['the demo database host is not named', (w) => { container(w).environment.pop(); }, /does not name its database host/],
    ['the task definition uses the production execution role', (w) => { demoTd(w).executionRoleArn = w.taskDefs[PROD_TD].executionRoleArn; }, /demo execution role/],
    ['the task definition uses the production task role', (w) => { demoTd(w).taskRoleArn = w.taskDefs[PROD_TD].taskRoleArn; }, /demo task role/],
    ['the task definition takes its image from the production repository', (w) => { container(w).image = `${E.PROD_IMAGE_REPOSITORY_URI}:latest`; }, /candidate repository/],
    ['the task definition takes its image from a look-alike repository', (w) => { container(w).image = `${E.CANDIDATE_IMAGE_REPOSITORY_URI}-x:latest`; }, /candidate repository/],
    ['the task definition has a second container', (w) => { demoTd(w).containerDefinitions.push({ name: 'sidecar', image: 'x' }); }, /exactly one container/],
    ['the application task definition reads the migration secret', (w) => { container(w).secrets.push({ name: 'MIGRATION_DATABASE_URL', valueFrom: MIGRATION_SECRET }); }, /application task definition reads the migration secret: MIGRATION_DATABASE_URL/],
    ['the application takes its own DATABASE_URL from the migration secret', (w) => { container(w).secrets[0].valueFrom = MIGRATION_SECRET; }, /reads the migration secret: DATABASE_URL/],
    ['there is no migration task definition', (w) => { delete w.taskDefs[MIGRATE_TD]; }, /task definition not found|migration task definition was not found/],
    ['the migration task definition takes DATABASE_URL from the application secret', (w) => { migrateTd(w).containerDefinitions[0].secrets[0].valueFrom = demoSecret('database-url'); }, /does not take DATABASE_URL from the migration secret/],
    ['the migration task definition takes DATABASE_URL from a production secret', (w) => { migrateTd(w).containerDefinitions[0].secrets[0].valueFrom = prodSecret('database-url'); }, /does not take DATABASE_URL from the migration secret/],
    ['the migration secret name is only a prefix of the one used', (w) => { migrateTd(w).containerDefinitions[0].secrets[0].valueFrom = `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:${E.DEMO_MIGRATION_SECRET_NAME}-old-AbCdEf`; }, /does not take DATABASE_URL from the migration secret/],
    ['the migration task definition reads a second secret', (w) => { migrateTd(w).containerDefinitions[0].secrets.push({ name: 'SESSION_SECRET', valueFrom: demoSecret('session-secret') }); }, /exactly one secret/],
    ['the migration task definition reads no secret', (w) => { migrateTd(w).containerDefinitions[0].secrets = []; }, /exactly one secret/],
    ['the migration task definition sets DATABASE_URL as a plain variable', (w) => { migrateTd(w).containerDefinitions[0].environment.push({ name: 'DATABASE_URL', value: 'postgres://elsewhere.invalid/db' }); }, /database address as a plain variable/],
    ['the migration task definition sets DIRECT_URL', (w) => { migrateTd(w).containerDefinitions[0].environment.push({ name: 'DIRECT_URL', value: 'postgres://elsewhere.invalid/db' }); }, /database address as a plain variable/],
    ['the migration task definition uses the application execution role', (w) => { migrateTd(w).executionRoleArn = role(E.DEMO_EXECUTION_ROLE); }, /migration execution role/],
    ['the migration task definition uses the production execution role', (w) => { migrateTd(w).executionRoleArn = w.taskDefs[PROD_TD].executionRoleArn; }, /migration execution role/],
    ['the migration task definition has a task role', (w) => { migrateTd(w).taskRoleArn = role(E.DEMO_TASK_ROLE); }, /has a task role/],
    ['the migration task definition names another database host', (w) => { migrateTd(w).containerDefinitions[0].environment[1].value = 'other-db.invalid'; }, /same database host/],
    ['the migration task definition is not a demo definition', (w) => { migrateTd(w).containerDefinitions[0].environment[0].value = 'false'; }, /migration task definition does not set DEMO_ENVIRONMENT=true/],
    ['the migration task definition does not name the application login', (w) => { migrateTd(w).containerDefinitions[0].environment.pop(); }, /does not name the application's database login/],
    ['the migration task definition takes its image from the production repository', (w) => { migrateTd(w).containerDefinitions[0].image = `${E.PROD_IMAGE_REPOSITORY_URI}:latest`; }, /migration task definition does not take its image from the candidate repository/],
    ['the migration task definition has a second container', (w) => { migrateTd(w).containerDefinitions.push({ name: 'sidecar', image: 'x' }); }, /migration task definition must have exactly one container/],
    ['the demo service shares a security group with production', (w) => { w.services[DEMO_SVC].networkConfiguration.awsvpcConfiguration.securityGroups.push('sg-prod-app'); }, /shares a security group/],
    ['the demo service assigns public addresses', (w) => { w.services[DEMO_SVC].networkConfiguration.awsvpcConfiguration.assignPublicIp = 'ENABLED'; }, /public addresses/],
    ['the demo service does not exist', (w) => { delete w.services[DEMO_SVC]; }, /demo service was not found/],
    ['the demo service is not active', (w) => { w.services[DEMO_SVC].status = 'INACTIVE'; }, /demo service was not found/],
    ['the built digest is not in the candidate repository', (w) => { /* a misdirected build, with the project-role boundary taken away so the script's own check is what is tested */ delete w.codebuild[E.CANDIDATE_CODEBUILD_PROJECT].serviceRole; w.codebuild[E.CANDIDATE_CODEBUILD_PROJECT].repository = PRODREPO; w.ecr[PRODREPO].tags[`c-${SHA}-4242-1`] = BUILT; }, /Could not read the digest|not in the candidate repository/],
  ];
  for (const [name, breakIt, message] of cases) {
    it(name, () => {
      const state = world();
      breakIt(state);
      const r = run({ vars: ENABLED, state });
      expect(r.output).toMatch(message);
      expect(r.calls.filter((c) => ['register-task-definition', 'run-task', 'update-service', 'put-image'].includes(c.op!) || c.tool === 'skopeo')).toEqual([]);
      expect(r.calls.filter((c) => c.tool === 'curl')).toEqual([]);
      expect(r.jobs.deploy.result).toBe('skipped');
      expect(r.calls.filter((c) => c.job === 'deploy')).toEqual([]);
      expect(r.finalState.services[PROD_SVC]).toEqual(world().services[PROD_SVC]);
    });
  }

  it('the scripts refuse a demo service name equal to the production service name, and a revision outside the demo family', () => {
    const base = { ...process.env, ...E, PROD_ECS_SERVICE: PROD_SVC, EXPECTED_DIGEST: BUILT, RUN_ID: '1', PATH: `${BIN}:${process.env.PATH}`, FAKE_STATE: '/nonexistent', FAKE_LOG: '/dev/null' };
    for (const script of ['demo-migrate.sh', 'demo-rollout.sh']) {
      const p = spawnSync('bash', [path.join(SCRIPTS, script)], { env: { ...base, DEMO_ECS_SERVICE: PROD_SVC, DEMO_TASK_DEFINITION: PINNED_TD }, encoding: 'utf8' });
      expect(p.status).toBe(1);
      expect(p.stdout).toMatch(/is the production service name/);
    }
    // never roll the demo service to a production revision, whatever its number
    for (const arn of [PROD_TD, `${TD}therapybill-app:18`]) {
      const p = spawnSync('bash', [path.join(SCRIPTS, 'demo-rollout.sh')], { env: { ...base, DEMO_TASK_DEFINITION: arn }, encoding: 'utf8' });
      expect(p.status).toBe(1);
      expect(p.stdout).toMatch(/not in the demo family/);
    }
  });
});

function stateFile(state: unknown): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-state-')), 'state.json');
  fs.writeFileSync(file, JSON.stringify(state));
  return file;
}
/** A world in which the demo stage has passed and promotion is about to run. */
function readyToPromote() {
  const w = world();
  w.ecr[CAND].digests.push(BUILT);
  w.taskDefs[PINNED_TD] = { ...w.taskDefs[DEMO_TD], containerDefinitions: [{ ...w.taskDefs[DEMO_TD].containerDefinitions[0], image: `${E.CANDIDATE_IMAGE_REPOSITORY_URI}@${BUILT}` }] };
  w.services[DEMO_SVC].taskDefinition = PINNED_TD;
  w.services[DEMO_SVC].runningDigests = [BUILT];
  return w;
}
function promote(state: World, env: Record<string, string> = {}) {
  const file = stateFile(state);
  const log = `${file}.log`;
  fs.writeFileSync(log, '');
  const p = spawnSync('bash', [path.join(SCRIPTS, 'promote.sh')], {
    env: { ...process.env, ...E, EXPECTED_DIGEST: BUILT, EXPECTED_SHA: SHA, DEMO_TASK_DEFINITION: PINNED_TD, PATH: `${BIN}:${process.env.PATH}`, FAKE_STATE: file, FAKE_LOG: log, FAKE_ROLE: PROMOTE_ROLE, FAKE_JOB: 'deploy', ...env },
    encoding: 'utf8',
  });
  const calls: CallRecord[] = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { status: p.status, out: `${p.stdout}${p.stderr}`, calls, final: JSON.parse(fs.readFileSync(file, 'utf8')) as World };
}

describe('promotion: stale runs and mismatches leave what production pulls unchanged', () => {
  it('control: a ready world promotes exactly the tested digest', () => {
    const p = promote(readyToPromote());
    expect(p.status).toBe(0);
    expect(p.final.ecr[PRODREPO].tags.latest).toBe(BUILT);
    expect(p.calls.filter((c) => c.denied)).toEqual([]);
  });

  const cases: Array<[string, (w: World) => void, RegExp, Record<string, string>?]> = [
    ['stale run: a later run has moved demo to another revision', (w) => { w.services[DEMO_SVC].taskDefinition = `${TD}${E.DEMO_TASK_FAMILY}:5`; }, /This run is stale/],
    ['stale run: demo is back on its earlier revision', (w) => { w.services[DEMO_SVC].taskDefinition = DEMO_TD; }, /This run is stale/],
    ['demo is no longer running the tested digest', (w) => { w.services[DEMO_SVC].runningDigests = [OTHER]; }, /no longer running the image this run tested/],
    ['demo has no running task', (w) => { w.services[DEMO_SVC].runningDigests = []; }, /no longer running the image this run tested/],
    ['the tested digest is gone from the candidate repository', (w) => { w.ecr[CAND].digests = [PREV]; }, /no longer in the candidate repository/],
    ['the copy fails', (w) => { w.copy.fails = true; }, /could not be copied/],
    ['the copy arrives with a different digest', (w) => { w.copy.changesDigest = OTHER; }, /copy does not have the tested digest/],
    ['no digest was handed over', () => {}, /No tested image digest/, { EXPECTED_DIGEST: 'latest' }],
    ['the candidate repository is configured as the production repository', () => {}, /candidate repository is the production repository/, { CANDIDATE_ECR_REPOSITORY: PRODREPO }],
  ];
  for (const [name, breakIt, message, env] of cases) {
    it(name, () => {
      const state = readyToPromote();
      breakIt(state);
      const p = promote(state, env);
      expect(p.status).toBe(1);
      expect(p.out).toMatch(message);
      expect(p.out).toContain('The image production pulls was not changed.');
      expect(p.final.ecr[PRODREPO].tags.latest).toBe(OLD);
      expect(p.calls.filter((c) => c.op === 'put-image')).toEqual([]);
    });
  }

  it('in a full run, a copy with the wrong digest stops production before its migration and rollout', () => {
    const state = world();
    state.copy.changesDigest = OTHER;
    const r = run({ vars: ENABLED, state });
    expect(r.jobs['deploy-demo'].result).toBe('success');
    expect(r.jobs.deploy.result).toBe('failure');
    expect(r.finalState.ecr[PRODREPO].tags.latest).toBe(OLD);
    expect(r.calls.filter((c) => c.job === 'deploy' && ['run-task', 'update-service', 'put-image'].includes(c.op!))).toEqual([]);
    expect(r.calls.filter((c) => c.role === PROD_ROLE)).toEqual([]); // the production role was never assumed
    expect(r.finalState.services[PROD_SVC].runningDigests).toEqual([OLD, OLD]);
  });

  it('production fails if its tasks end up on an image other than the tested one', () => {
    const state = world();
    state.services[PROD_SVC].rolloutKeepsOldImage = true;
    const r = run({ vars: ENABLED, state });
    expect(r.jobs.deploy.result).toBe('failure');
    expect(r.output).toMatch(/therapybill-service is not running only the image this run verified/);
  });

  it('the final check runs under the read-only role, covers the tag and the running tasks, and is the last thing with credentials', () => {
    const r = run({ vars: ENABLED });
    const final = r.calls.filter((c) => c.role === VERIFY_ROLE && c.tool === 'aws');
    expect(final.map((c) => `${c.service} ${c.op}`)).toEqual(['ecr describe-images', 'ecs list-tasks', 'ecs describe-tasks']);
    expect(final[0].flags).toMatchObject({ 'repository-name': [PRODREPO], 'image-ids': ['imageTag=latest'] });
    expect(final[1].flags).toMatchObject({ 'service-name': [PROD_SVC] });
    expect(final.filter((c) => c.denied)).toEqual([]);
    const lastAws = r.calls.filter((c) => c.tool === 'aws').pop()!;
    expect(lastAws.role).toBe(VERIFY_ROLE);
    // the promotion role is used for promotion only: nothing after the repoint
    const repoint = r.calls.findIndex((c) => c.op === 'put-image');
    expect(r.calls.slice(repoint + 1).filter((c) => c.role === PROMOTE_ROLE).map((c) => c.op)).toEqual(['describe-images']);
    const step = r.steps.find((x) => x.name === 'Confirm production pulls and runs the image the demo stage tested')!;
    expect(step.role).toBe(VERIFY_ROLE);
    expect(step.output).toContain(`Tag points at the verified image (${BUILT})`);
    expect(step.output).toContain(`${PROD_SVC} runs the verified image (${BUILT})`);
  });

  it('the final check fails if the tag was moved again after promotion', () => {
    const state = world();
    state.meanwhile[PROD_SVC] = { tagMoves: { repository: PRODREPO, tag: 'latest', digest: OTHER } };
    const r = run({ vars: ENABLED, state });
    expect(r.jobs.deploy.result).toBe('failure');
    expect(r.output).toMatch(/The tag does not point at the image this run verified/);
  });

  it('production refuses a commit other than the one the demo stage built, before assuming any role', () => {
    const r = run({ vars: ENABLED, shaByJob: { deploy: 'f'.repeat(40) } });
    expect(r.jobs['deploy-demo'].result).toBe('success');
    expect(r.jobs.deploy.result).toBe('failure');
    expect(r.output).toMatch(/different commit from the one the demo stage verified/);
    expect(r.calls.filter((c) => c.job === 'deploy')).toEqual([]);
    expect(r.finalState.ecr[PRODREPO].tags.latest).toBe(OLD);
  });

  it('the demo job refuses a commit other than the one that was built', () => {
    const r = run({ vars: ENABLED, shaByJob: { 'deploy-demo': 'f'.repeat(40) } });
    expect(r.jobs['deploy-demo'].result).toBe('failure');
    expect(r.jobs.deploy.result).toBe('skipped');
    expect(r.calls.filter((c) => c.job === 'deploy-demo')).toEqual([]);
    productionUntouched(r);
  });

  it('image checks refuse a missing or malformed digest instead of comparing against nothing', () => {
    for (const digest of ['', 'latest', 'sha256:abc']) {
      for (const args of [['exists', CAND], ['tag', PRODREPO, 'latest'], ['service', 'c', 's']]) {
        const p = spawnSync('bash', [path.join(SCRIPTS, 'verify-image.sh'), ...args], { env: { ...process.env, EXPECTED_DIGEST: digest }, encoding: 'utf8' });
        expect(p.status).not.toBe(0);
      }
    }
  });

  it('every job checks out the same ref expression', () => {
    const refs = Object.values<any>(doc.jobs).flatMap((j) => j.steps.filter((s: any) => String(s.uses).startsWith('actions/checkout')).map((s: any) => s.with?.ref));
    expect(refs.length).toBe(5);
    expect(new Set(refs)).toEqual(new Set(['${{ github.event.inputs.sha || github.sha }}']));
  });
});

describe('the build and demo roles cannot write to production', () => {
  const attempt = (roleName: string, tool: 'aws' | 'skopeo', args: string[]) => {
    const file = stateFile(readyToPromote());
    const p = spawnSync(tool, args, { env: { ...process.env, PATH: `${BIN}:${process.env.PATH}`, FAKE_STATE: file, FAKE_LOG: '/dev/null', FAKE_ROLE: roleName }, encoding: 'utf8', input: '' });
    return { status: p.status, err: p.stderr, final: JSON.parse(fs.readFileSync(file, 'utf8')) };
  };
  const prodRegister = JSON.stringify({ family: 'therapybill-app', executionRoleArn: role('therapybill-ecs-execution-role'), taskRoleArn: role('therapybill-ecs-task-role'), containerDefinitions: [{ name: 'x', image: 'y:latest' }] });
  const productionWrites: Array<[string, 'aws' | 'skopeo', string[]]> = [
    ['roll the production service', 'aws', ['ecs', 'update-service', '--cluster', E.ECS_CLUSTER, '--service', PROD_SVC, '--force-new-deployment']],
    ['point the production service at another revision', 'aws', ['ecs', 'update-service', '--cluster', E.ECS_CLUSTER, '--service', PROD_SVC, '--task-definition', PINNED_TD]],
    ['run a task from the production task definition', 'aws', ['ecs', 'run-task', '--cluster', E.ECS_CLUSTER, '--task-definition', PROD_TD]],
    ['register a revision carrying the production roles', 'aws', ['ecs', 'register-task-definition', '--cli-input-json', prodRegister]],
    ['repoint the tag production pulls', 'aws', ['ecr', 'put-image', '--repository-name', PRODREPO, '--image-tag', 'latest', '--image-manifest', `manifest-of:${BUILT}`]],
    ['copy an image into the production repository', 'skopeo', ['copy', '--preserve-digests', `docker://${E.CANDIDATE_IMAGE_REPOSITORY_URI}@${BUILT}`, `docker://${E.PROD_IMAGE_REPOSITORY_URI}:latest`]],
    ['start the production build project', 'aws', ['codebuild', 'start-build', '--project-name', E.CODEBUILD_PROJECT]],
    ['overwrite the production build source', 'aws', ['s3', 'cp', '/dev/null', `s3://${E.S3_BUCKET}/${E.S3_KEY}`]],
  ];
  for (const roleName of [BUILD_ROLE, DEMO_ROLE]) {
    for (const [what, tool, args] of productionWrites) {
      it(`${roleName} cannot ${what}`, () => {
        const a = attempt(roleName, tool, args);
        expect(a.status).not.toBe(0);
        expect(a.err).toMatch(/AccessDenied/);
        expect(a.final).toEqual(readyToPromote());
      });
    }
  }

  it('control: the same attempts succeed for a role the fixture does not restrict, so the refusals above come from the statements', () => {
    for (const [, tool, args] of productionWrites) expect(attempt('', tool, args).status).toBe(0);
  });

  it('the build role cannot act on the demo environment either, and the demo role cannot build or run a demo revision in another cluster', () => {
    expect(attempt(BUILD_ROLE, 'aws', ['ecs', 'update-service', '--cluster', E.ECS_CLUSTER, '--service', DEMO_SVC, '--task-definition', PINNED_TD]).status).not.toBe(0);
    expect(attempt(BUILD_ROLE, 'aws', ['ecs', 'run-task', '--cluster', E.ECS_CLUSTER, '--task-definition', PINNED_TD]).status).not.toBe(0);
    expect(attempt(DEMO_ROLE, 'aws', ['codebuild', 'start-build', '--project-name', E.CANDIDATE_CODEBUILD_PROJECT]).status).not.toBe(0);
    expect(attempt(DEMO_ROLE, 'aws', ['ecs', 'run-task', '--cluster', 'another-cluster', '--task-definition', MIGRATE_TD]).status).not.toBe(0);
    expect(attempt(DEMO_ROLE, 'aws', ['ecs', 'run-task', '--cluster', E.ECS_CLUSTER, '--task-definition', MIGRATE_TD]).status).toBe(0);
    // The only one-off task the demo role can start is the migration: not the application definition.
    expect(attempt(DEMO_ROLE, 'aws', ['ecs', 'run-task', '--cluster', E.ECS_CLUSTER, '--task-definition', PINNED_TD]).status).not.toBe(0);
    expect(attempt(DEMO_ROLE, 'aws', ['ecs', 'run-task', '--cluster', E.ECS_CLUSTER, '--task-definition', DEMO_TD]).status).not.toBe(0);
  });

  it('the promotion role can repoint the image but cannot roll, run, register or pass anything', () => {
    for (const [what, tool, args] of productionWrites.filter(([w]) => /roll|point the production service|run a task|register|build/.test(w))) {
      expect(attempt(PROMOTE_ROLE, tool, args).status, what).not.toBe(0);
    }
  });

  it('no statement of the build or demo role allows passing a production role or any write on a production resource', () => {
    for (const roleName of [BUILD_ROLE, DEMO_ROLE]) {
      for (const s of POLICIES[roleName].statements.filter((x: any) => x.Effect === 'Allow')) {
        const resources: string[] = s.Resource ?? [];
        const readOnly = s.Action.every((a: string) => /:(Describe|List|Get|BatchGet)/.test(a));
        if (s.Action.includes('iam:PassRole')) expect(resources.every((x) => /role\/therapybill-demo-(ecs-(execution|task)|migrate-execution)-role$/.test(x))).toBe(true);
        if (s.Action.includes('ecs:RegisterTaskDefinition')) continue; // cannot be resource-scoped; bounded by PassRole (tested above)
        if (!readOnly) for (const x of resources) expect(x).toMatch(/candidate|demo/);
      }
    }
  });

  it('trust: the build and demo roles are for main-branch jobs; only the gated production environment can assume the promotion role', () => {
    expect(POLICIES[BUILD_ROLE].trustSubjects).toEqual(['repo:mathiasdan123/AIBillingSystem:ref:refs/heads/main']);
    expect(POLICIES[DEMO_ROLE].trustSubjects).toEqual(['repo:mathiasdan123/AIBillingSystem:ref:refs/heads/main']);
    expect(POLICIES[PROMOTE_ROLE].trustSubjects).toEqual(['repo:mathiasdan123/AIBillingSystem:environment:production']);
    const assumed = (job: string) => doc.jobs[job].steps.filter((s: any) => String(s.uses).startsWith('aws-actions/configure-aws-credentials')).map((s: any) => s.with['role-to-assume']);
    expect(assumed('plan')).toEqual([]);
    expect(assumed('build')).toEqual(['${{ env.BUILD_ROLE_ARN }}']);
    expect(assumed('deploy-demo')).toEqual(['${{ env.DEMO_DEPLOY_ROLE_ARN }}']);
    expect(assumed('deploy')).toEqual(['${{ env.PROMOTE_ROLE_ARN }}', '${{ env.ROLE_ARN }}', '${{ env.VERIFY_ROLE_ARN }}']);
    expect(POLICIES[VERIFY_ROLE].trustSubjects).toEqual(['repo:mathiasdan123/AIBillingSystem:environment:production']);
    expect(doc.jobs.deploy.environment).toBe('production');
    expect(new Set([E.BUILD_ROLE_ARN, E.DEMO_DEPLOY_ROLE_ARN, E.PROMOTE_ROLE_ARN, E.VERIFY_ROLE_ARN, E.ROLE_ARN]).size).toBe(5);
  });

  it('in a full enabled run the build and demo roles make no write outside the candidate and demo resources', () => {
    const r = run({ vars: ENABLED });
    const pre = writes(r.calls).filter((c) => c.role === BUILD_ROLE || c.role === DEMO_ROLE);
    expect(pre.length).toBe(6); // upload, build, two pinned revisions, migration task, demo rollout
    for (const c of pre) expect(JSON.stringify([c.flags, c.positional])).toMatch(/candidate|demo/);
  });
});

describe('production demo-off check: read-only and fail-closed', () => {
  const check = (state: World, env: Record<string, string> = {}) => {
    const file = stateFile(state);
    const log = `${file}.log`;
    fs.writeFileSync(log, '');
    const p = spawnSync('bash', [path.join(SCRIPTS, 'verify-prod-demo-off.sh')], {
      env: { ...process.env, ECS_CLUSTER: E.ECS_CLUSTER, PROD_ECS_SERVICE: PROD_SVC, PROD_CONTAINER_NAME: E.PROD_CONTAINER_NAME, PATH: `${BIN}:${process.env.PATH}`, FAKE_STATE: file, FAKE_LOG: log, FAKE_ROLE: DEMO_ROLE, FAKE_JOB: 'deploy-demo', ...env },
      encoding: 'utf8',
    });
    const calls: CallRecord[] = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return { status: p.status, out: `${p.stdout}${p.stderr}`, calls, unchanged: JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8'))) === JSON.stringify(state) };
  };
  const c = (w: World) => w.taskDefs[PROD_TD].containerDefinitions[0];
  const setEnv = (w: World, entries: Array<Record<string, unknown>>) => { c(w).environment = [{ name: 'NODE_ENV', value: 'production' }, ...entries]; };

  const passing: Array<[string, (w: World) => void]> = [
    ['both switches unset', (w) => setEnv(w, [])],
    ['sample sign-in explicitly false, demo switch unset (production today)', (w) => setEnv(w, [{ name: 'DEMO_LOGIN_ENABLED', value: 'false' }])],
    ['both explicitly false', (w) => setEnv(w, [{ name: 'DEMO_LOGIN_ENABLED', value: 'false' }, { name: 'DEMO_ENVIRONMENT', value: 'false' }])],
    ['off spelled FALSE with padding, and an empty value', (w) => setEnv(w, [{ name: 'DEMO_LOGIN_ENABLED', value: ' FALSE ' }, { name: 'DEMO_ENVIRONMENT', value: '' }])],
    ['no environment list at all', (w) => { delete c(w).environment; }],
    ['empty environmentFiles and unrelated secrets', (w) => { c(w).environmentFiles = []; }],
    ['a sidecar container that declares neither switch', (w) => { w.taskDefs[PROD_TD].containerDefinitions.push({ name: 'sidecar', image: 'x', environment: [{ name: 'OTHER', value: 'true' }] }); }],
  ];
  for (const [name, arrange] of passing) {
    it(`passes: ${name}`, () => {
      const state = world();
      arrange(state);
      const r = check(state);
      expect(r.out).toContain('sample sign-in off, demo switch off');
      expect(r.status).toBe(0);
    });
  }

  const refusing: Array<[string, (w: World) => void, RegExp]> = [
    ['sample sign-in on', (w) => setEnv(w, [{ name: 'DEMO_LOGIN_ENABLED', value: 'true' }]), /enables a demo-only switch/],
    ['sample sign-in on, odd case and padding', (w) => setEnv(w, [{ name: 'DEMO_LOGIN_ENABLED', value: ' TRUE ' }]), /enables a demo-only switch/],
    ['demo switch on', (w) => setEnv(w, [{ name: 'DEMO_ENVIRONMENT', value: 'true' }]), /enables a demo-only switch/],
    ['a value that is neither on nor a known off: 1', (w) => setEnv(w, [{ name: 'DEMO_LOGIN_ENABLED', value: '1' }]), /cannot be read as off/],
    ['a value that is neither on nor a known off: yes', (w) => setEnv(w, [{ name: 'DEMO_ENVIRONMENT', value: 'yes' }]), /cannot be read as off/],
    ['a non-string value', (w) => setEnv(w, [{ name: 'DEMO_LOGIN_ENABLED', value: true }]), /cannot be read as off/],
    ['declared twice (false then true)', (w) => setEnv(w, [{ name: 'DEMO_LOGIN_ENABLED', value: 'false' }, { name: 'DEMO_LOGIN_ENABLED', value: 'true' }]), /declared more than once/],
    ['declared twice, both false', (w) => setEnv(w, [{ name: 'DEMO_ENVIRONMENT', value: 'false' }, { name: 'DEMO_ENVIRONMENT', value: 'false' }]), /declared more than once/],
    ['declared under a different spelling', (w) => setEnv(w, [{ name: 'Demo_Login_Enabled', value: 'true' }]), /different spelling/],
    ['sample sign-in supplied from a secret', (w) => { c(w).secrets.push({ name: 'DEMO_LOGIN_ENABLED', valueFrom: prodSecret('demo-login') }); }, /supplied from a secret/],
    ['demo switch supplied from a secret', (w) => { c(w).secrets.push({ name: 'DEMO_ENVIRONMENT', valueFrom: 'arn:aws:ssm:us-east-1:773320320189:parameter/x' }); }, /supplied from a secret/],
    ['declared false in plain AND supplied from a secret', (w) => { setEnv(w, [{ name: 'DEMO_LOGIN_ENABLED', value: 'false' }]); c(w).secrets.push({ name: 'DEMO_LOGIN_ENABLED', valueFrom: prodSecret('x') }); }, /supplied from a secret/],
    ['the container loads an environment file', (w) => { c(w).environmentFiles = [{ type: 's3', value: 'arn:aws:s3:::bucket/prod.env' }]; }, /environment files/],
    ['environment file present even with both switches explicitly false', (w) => { setEnv(w, [{ name: 'DEMO_LOGIN_ENABLED', value: 'false' }, { name: 'DEMO_ENVIRONMENT', value: 'false' }]); c(w).environmentFiles = [{ type: 's3', value: 'arn:aws:s3:::bucket/prod.env' }]; }, /environment files/],
    ['a switch declared in another container', (w) => { w.taskDefs[PROD_TD].containerDefinitions.push({ name: 'sidecar', image: 'x', environment: [{ name: 'DEMO_LOGIN_ENABLED', value: 'true' }] }); }, /another container/],
    ['the intended container is missing', (w) => { c(w).name = 'renamed'; }, /intended application container is not in/],
    ['two containers have the intended name', (w) => { w.taskDefs[PROD_TD].containerDefinitions.push({ ...c(w) }); }, /more than one container with the intended name/],
    ['the environment list is malformed', (w) => { c(w).environment = { DEMO_LOGIN_ENABLED: 'false' }; }, /could not be evaluated/],
    ['an environment entry has no name', (w) => setEnv(w, [{ value: 'true' }]), /entry in the production container is malformed/],
    ['the task definition has no container list', (w) => { w.raw.describeTaskDefinition = { [PROD_TD]: { taskDefinition: { taskDefinitionArn: PROD_TD } } }; }, /lists no containers/],
    ['the task definition cannot be read', (w) => { w.raw.describeTaskDefinition = { [PROD_TD]: 'ERROR' }; }, /task definition could not be read/],
    ['the task definition answer is empty', (w) => { w.raw.describeTaskDefinition = { [PROD_TD]: {} }; }, /answer is malformed/],
    ['the answer is for a different task definition', (w) => { w.raw.describeTaskDefinition = { [PROD_TD]: { taskDefinition: { ...w.taskDefs[PROD_TD], taskDefinitionArn: `${TD}therapybill-app:6` } } }; }, /not the one the production service is on/],
    ['the service cannot be read', (w) => { w.raw.describeServices = { [PROD_SVC]: 'ERROR' }; }, /service configuration could not be read/],
    ['the service is not found', (w) => { w.raw.describeServices = { [PROD_SVC]: { services: [] } }; }, /not found exactly once/],
    ['the service answer lists it twice', (w) => { const one = { serviceName: PROD_SVC, status: 'ACTIVE', taskDefinition: PROD_TD }; w.raw.describeServices = { [PROD_SVC]: { services: [one, one] } }; }, /not found exactly once/],
    ['the service is not active', (w) => { w.services[PROD_SVC].status = 'DRAINING'; }, /not active/],
    ['the service names no task definition', (w) => { w.raw.describeServices = { [PROD_SVC]: { services: [{ serviceName: PROD_SVC, status: 'ACTIVE' }] } }; }, /names no task definition/],
    ['the task definition reference is malformed', (w) => { w.raw.describeServices = { [PROD_SVC]: { services: [{ serviceName: PROD_SVC, status: 'ACTIVE', taskDefinition: 'therapybill-app' }] } }; }, /reference is malformed/],
    ['the answer is not JSON-shaped as expected', (w) => { w.raw.describeServices = { [PROD_SVC]: { services: 'nope' } }; }, /could not be parsed|not found exactly once/],
  ];
  for (const [name, arrange, message] of refusing) {
    it(`refuses: ${name}`, () => {
      const state = world();
      arrange(state);
      const r = check(state);
      expect(r.status).toBe(1);
      expect(r.out).toMatch(message);
      expect(r.out).toContain('::error title=Production configuration not proven::');
    });
  }

  it('reads the task definition the service is actually on, not the newest one in the family', () => {
    const state = world();
    // a newer revision exists with the switch on, but the service is still on :7
    state.taskDefs[`${TD}therapybill-app:8`] = { ...state.taskDefs[PROD_TD], containerDefinitions: [{ ...c(state), environment: [{ name: 'DEMO_LOGIN_ENABLED', value: 'true' }] }] };
    expect(check(state).status).toBe(0);
    state.services[PROD_SVC].taskDefinition = `${TD}therapybill-app:8`;
    expect(check(state).status).toBe(1);
  });

  it('is two read-only configuration calls and nothing else: no request to production, no secret or file read, no change', () => {
    const state = world();
    c(state).secrets.push({ name: 'DEMO_LOGIN_ENABLED', valueFrom: prodSecret('demo-login') });
    c(state).environmentFiles = [{ type: 's3', value: 'arn:aws:s3:::bucket/prod.env' }];
    for (const w of [world(), state]) {
      const r = check(w);
      expect(r.calls.map((x) => `${x.tool} ${x.service} ${x.op}`)).toEqual(['aws ecs describe-services', 'aws ecs describe-task-definition']);
      expect(r.unchanged).toBe(true);
    }
    const source = fs.readFileSync(path.join(SCRIPTS, 'verify-prod-demo-off.sh'), 'utf8');
    const code = source.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
    for (const word of ['curl', 'http', 'secretsmanager', 'ssm ', 's3 ', 'get-secret', 'get-object', 'valueFrom']) expect(code).not.toContain(word);
    expect(code.match(/\baws\s+\w+\s+[\w-]+/g)).toEqual(['aws ecs describe-services', 'aws ecs describe-task-definition']);
  });

  it('never prints a configured value', () => {
    const state = world();
    setEnv(state, [{ name: 'DEMO_LOGIN_ENABLED', value: 'maybe-VALUE-MARKER' }, { name: 'SOMETHING_ELSE', value: 'OTHER-VALUE-MARKER' }]);
    const r = check(state);
    expect(r.status).toBe(1);
    expect(r.out).not.toContain('VALUE-MARKER');
  });

  it('in the workflow it runs first in the demo job, with the intended container name, before anything is registered or started', () => {
    const steps = doc.jobs['deploy-demo'].steps.filter((x: any) => x.run).map((x: any) => x.run);
    expect(steps[1]).toBe('bash scripts/deploy/verify-prod-demo-off.sh');
    expect(E.PROD_CONTAINER_NAME).toBe('therapybill-app');
  });
});

describe('the final verification role can read and nothing else', () => {
  const as = (roleName: string, args: string[]) => {
    const file = stateFile(readyToPromote());
    const p = spawnSync('aws', args, { env: { ...process.env, PATH: `${BIN}:${process.env.PATH}`, FAKE_STATE: file, FAKE_LOG: '/dev/null', FAKE_ROLE: roleName }, encoding: 'utf8' });
    return { status: p.status, err: p.stderr, unchanged: JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8'))) === JSON.stringify(readyToPromote()) };
  };
  const cluster = E.ECS_CLUSTER;
  const taskArn = `arn:aws:ecs:us-east-1:${ACCOUNT}:task/${cluster}/svc.${PROD_SVC}.0`;

  it('the reads the check needs are allowed', () => {
    expect(as(VERIFY_ROLE, ['ecr', 'describe-images', '--repository-name', PRODREPO, '--image-ids', 'imageTag=latest']).status).toBe(0);
    expect(as(VERIFY_ROLE, ['ecs', 'list-tasks', '--cluster', cluster, '--service-name', PROD_SVC]).status).toBe(0);
    expect(as(VERIFY_ROLE, ['ecs', 'describe-tasks', '--cluster', cluster, '--tasks', taskArn]).status).toBe(0);
  });

  const forbidden: Array<[string, string[]]> = [
    ['overwrite the image production pulls', ['ecr', 'put-image', '--repository-name', PRODREPO, '--image-tag', 'latest', '--image-manifest', `manifest-of:${OTHER}`]],
    ['write any other tag', ['ecr', 'put-image', '--repository-name', PRODREPO, '--image-tag', 'x', '--image-manifest', `manifest-of:${OTHER}`]],
    ['delete an image', ['ecr', 'batch-delete-image', '--repository-name', PRODREPO, '--image-ids', 'imageTag=latest']],
    ['write to the candidate repository', ['ecr', 'put-image', '--repository-name', CAND, '--image-tag', 'x', '--image-manifest', `manifest-of:${OTHER}`]],
    ['read the candidate repository', ['ecr', 'describe-images', '--repository-name', CAND, '--image-ids', `imageDigest=${BUILT}`]],
    ['pull image content', ['ecr', 'batch-get-image', '--repository-name', PRODREPO, '--image-ids', 'imageTag=latest']],
    ['sign in to the registry', ['ecr', 'get-login-password']],
    ['run a production task', ['ecs', 'run-task', '--cluster', cluster, '--task-definition', PROD_TD]],
    ['run a demo task', ['ecs', 'run-task', '--cluster', cluster, '--task-definition', PINNED_TD]],
    ['roll the production service', ['ecs', 'update-service', '--cluster', cluster, '--service', PROD_SVC, '--force-new-deployment']],
    ['change the demo service', ['ecs', 'update-service', '--cluster', cluster, '--service', DEMO_SVC, '--task-definition', DEMO_TD]],
    ['register a task definition', ['ecs', 'register-task-definition', '--cli-input-json', JSON.stringify({ family: 'x', containerDefinitions: [{ name: 'x', image: 'y' }] })]],
    ['read a task definition (variables)', ['ecs', 'describe-task-definition', '--task-definition', PROD_TD]],
    ['read a secret', ['secretsmanager', 'get-secret-value', '--secret-id', 'therapybill/stedi-api-key']],
    ['start a build', ['codebuild', 'start-build', '--project-name', E.CODEBUILD_PROJECT]],
    ['upload build source', ['s3', 'cp', '/dev/null', `s3://${E.S3_BUCKET}/${E.S3_KEY}`]],
    ['read tasks in another cluster', ['ecs', 'list-tasks', '--cluster', 'another', '--service-name', PROD_SVC]],
    ['describe a task in another cluster', ['ecs', 'describe-tasks', '--cluster', 'another', '--tasks', `arn:aws:ecs:us-east-1:${ACCOUNT}:task/another/svc.${PROD_SVC}.0`]],
  ];
  for (const [what, args] of forbidden) {
    it(`cannot ${what}`, () => {
      const a = as(VERIFY_ROLE, args);
      expect(a.status).not.toBe(0);
      expect(a.err).toMatch(/AccessDenied/);
      expect(a.unchanged).toBe(true);
    });
  }

  it('has no write action in any allow statement, and the workflow no longer uses the promotion role for the final check', () => {
    for (const st of POLICIES[VERIFY_ROLE].statements.filter((x: any) => x.Effect === 'Allow')) {
      for (const action of st.Action) expect(action).toMatch(/^(ecr:DescribeImages|ecs:DescribeServices|ecs:ListTasks|ecs:DescribeTasks)$/);
    }
    const steps = doc.jobs.deploy.steps;
    const finalCreds = steps.findIndex((x: any) => x.name === 'Configure read-only verification credentials (OIDC)');
    expect(steps[finalCreds].with['role-to-assume']).toBe('${{ env.VERIFY_ROLE_ARN }}');
    expect(steps.slice(finalCreds).filter((x: any) => JSON.stringify(x).includes('PROMOTE_ROLE_ARN'))).toEqual([]);
  });
});

describe('the candidate build project\'s own role is a separate boundary', () => {
  const candidate = () => world().codebuild[E.CANDIDATE_CODEBUILD_PROJECT];

  it('is a different principal from the role that starts the build, trusted by the build service for that one project', () => {
    expect(CODEBUILD_ROLE).not.toBe(BUILD_ROLE);
    expect(POLICIES[CODEBUILD_ROLE].trustService).toBe('codebuild.amazonaws.com');
    expect(POLICIES[CODEBUILD_ROLE].trustSourceArn).toBe(`arn:aws:codebuild:us-east-1:${ACCOUNT}:project/${E.CANDIDATE_CODEBUILD_PROJECT}`);
    expect(POLICIES[CODEBUILD_ROLE].trustSubjects).toBeUndefined(); // no workflow can assume it
    expect(candidate().serviceRole).toBe(CODEBUILD_ROLE);
  });

  it('it can build and publish its candidate: source from the candidates prefix, image to the candidate repository', () => {
    const r = run({ vars: ENABLED });
    const build = r.calls.find((c) => c.tool === 'build')!;
    const tag = `c-${SHA}-4242-1`;
    expect(build).toMatchObject({ serviceRole: CODEBUILD_ROLE, role: BUILD_ROLE, job: 'build' });
    expect(build.denied).toBeUndefined();
    expect(build.needs).toEqual([
      `s3:GetObject arn:aws:s3:::${E.S3_BUCKET}/candidates/${tag}.zip`,
      'ecr:GetAuthorizationToken *',
      `ecr:PutImage arn:aws:ecr:us-east-1:${ACCOUNT}:repository/${CAND}`,
    ]);
    expect(r.finalState.ecr[CAND].tags[tag]).toBe(BUILT);
    expect(r.jobs.build.result).toBe('success');
  });

  const misuse: Array<[string, (w: World) => void, string[]?]> = [
    ['a build spec that pushes to the production repository', (w) => { w.codebuild[E.CANDIDATE_CODEBUILD_PROJECT].repository = PRODREPO; }],
    ['a build spec that reads a production secret', (w) => { w.codebuild[E.CANDIDATE_CODEBUILD_PROJECT].alsoReadsSecret = 'therapybill/sentry-auth-token'; }],
    ['a build spec that reads a demo secret', (w) => { w.codebuild[E.CANDIDATE_CODEBUILD_PROJECT].alsoReadsSecret = 'therapybill-demo/database-url'; }],
  ];
  for (const [name, arrange] of misuse) {
    it(`${name} fails the build: nothing is published, production is untouched`, () => {
      const state = world();
      arrange(state);
      const r = run({ vars: ENABLED, state });
      expect(r.calls.find((c) => c.tool === 'build')!.denied).toBeDefined();
      expect(r.jobs.build.result).toBe('failure');
      expect(r.jobs.deploy.result).toBe('skipped');
      expect(r.finalState.ecr[CAND].tags).toEqual({});
      productionUntouched(r);
    });
  }

  it('a build pointed at source outside the candidates prefix fails', () => {
    const file = stateFile(world());
    const start = spawnSync('aws', ['codebuild', 'start-build', '--project-name', E.CANDIDATE_CODEBUILD_PROJECT, '--source-location-override', `${E.S3_BUCKET}/${E.S3_KEY}`, '--environment-variables-override', 'name=IMAGE_TAG,value=c-x,type=PLAINTEXT'],
      { env: { ...process.env, PATH: `${BIN}:${process.env.PATH}`, FAKE_STATE: file, FAKE_LOG: '/dev/null', FAKE_ROLE: BUILD_ROLE }, encoding: 'utf8' });
    expect(start.status).toBe(0); // the caller may start it; the project's role is what stops the build
    const final = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(Object.values(final.buildResults)).toEqual(['FAILED']);
    expect(final.ecr).toEqual(world().ecr);
  });

  const as = (args: string[], tool: 'aws' | 'skopeo' = 'aws') => {
    const file = stateFile(readyToPromote());
    const p = spawnSync(tool, args, { env: { ...process.env, PATH: `${BIN}:${process.env.PATH}`, FAKE_STATE: file, FAKE_LOG: '/dev/null', FAKE_ROLE: CODEBUILD_ROLE }, encoding: 'utf8', input: '' });
    return { status: p.status, err: p.stderr, unchanged: JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8'))) === JSON.stringify(readyToPromote()) };
  };
  const forbidden: Array<[string, string[], ('aws' | 'skopeo')?]> = [
    ['write the tag production pulls', ['ecr', 'put-image', '--repository-name', PRODREPO, '--image-tag', 'latest', '--image-manifest', `manifest-of:${BUILT}`]],
    ['write any tag in the production repository', ['ecr', 'put-image', '--repository-name', PRODREPO, '--image-tag', 'buildcache', '--image-manifest', `manifest-of:${BUILT}`]],
    ['copy an image into the production repository', ['copy', '--preserve-digests', `docker://${E.CANDIDATE_IMAGE_REPOSITORY_URI}@${BUILT}`, `docker://${E.PROD_IMAGE_REPOSITORY_URI}:latest`], 'skopeo'],
    ['delete an image from the production repository', ['ecr', 'batch-delete-image', '--repository-name', PRODREPO, '--image-ids', 'imageTag=latest']],
    ['read the error-tracking upload token', ['secretsmanager', 'get-secret-value', '--secret-id', 'therapybill/sentry-auth-token']],
    ['read the production database secret', ['secretsmanager', 'get-secret-value', '--secret-id', 'therapybill/database-url']],
    ['read the clearinghouse key', ['secretsmanager', 'get-secret-value', '--secret-id', 'therapybill/stedi-api-key']],
    ['read a demo secret', ['secretsmanager', 'get-secret-value', '--secret-id', 'therapybill-demo/database-url']],
    ['roll the production service', ['ecs', 'update-service', '--cluster', E.ECS_CLUSTER, '--service', PROD_SVC, '--force-new-deployment']],
    ['run a production task', ['ecs', 'run-task', '--cluster', E.ECS_CLUSTER, '--task-definition', PROD_TD]],
    ['register a task definition', ['ecs', 'register-task-definition', '--cli-input-json', JSON.stringify({ family: 'therapybill-app', containerDefinitions: [{ name: 'x', image: 'y' }] })]],
    ['roll the demo service', ['ecs', 'update-service', '--cluster', E.ECS_CLUSTER, '--service', DEMO_SVC, '--task-definition', PINNED_TD]],
    ['overwrite the production build source', ['s3', 'cp', '/dev/null', `s3://${E.S3_BUCKET}/${E.S3_KEY}`]],
    ['start the production build project', ['codebuild', 'start-build', '--project-name', E.CODEBUILD_PROJECT]],
    ['start itself again', ['codebuild', 'start-build', '--project-name', E.CANDIDATE_CODEBUILD_PROJECT]],
  ];
  for (const [what, args, tool] of forbidden) {
    it(`cannot ${what}`, () => {
      const a = as(args, tool ?? 'aws');
      expect(a.status).not.toBe(0);
      expect(a.err).toMatch(/AccessDenied/);
      expect(a.unchanged).toBe(true);
    });
  }

  it('can write to the candidate repository directly (control)', () => {
    expect(as(['ecr', 'put-image', '--repository-name', CAND, '--image-tag', 'c-x', '--image-manifest', `manifest-of:${BUILT}`]).status).toBe(0);
  });

  it('no allow statement names a production repository, secret, service or task definition', () => {
    for (const st of POLICIES[CODEBUILD_ROLE].statements.filter((x: any) => x.Effect === 'Allow')) {
      for (const action of st.Action) expect(action).not.toMatch(/^(secretsmanager|ssm|ecs|iam|kms):/);
      if (st.Action.some((a: string) => a.startsWith('ecr:') && a !== 'ecr:GetAuthorizationToken')) expect(st.Resource).toEqual([`arn:aws:ecr:us-east-1:${ACCOUNT}:repository/${CAND}`]);
      if (st.Action.some((a: string) => a.startsWith('s3:'))) expect(st.Resource).toEqual([`arn:aws:s3:::${E.S3_BUCKET}/candidates/*`]);
    }
  });

  it('the legacy production build project is not modelled or changed', () => {
    expect(world().codebuild['therapybill-build'].serviceRole).toBeUndefined();
    expect(run({}).calls.filter((c) => c.tool === 'build')).toEqual([]);
  });
});

describe('manual bypass (skip_demo)', () => {
  it('on a manual run with the stage on: demo is skipped, production deploys the old way, and the bypass is recorded in three places', () => {
    const r = run({ vars: ENABLED, event: 'workflow_dispatch', inputs: { skip_demo: 'true' } });
    expect(r.jobs.plan.outputs).toEqual({ demo: 'false', demo_enabled: 'true', skip_demo_used: 'true' });
    expect(r.jobs.build.result).toBe('skipped');
    expect(r.jobs['deploy-demo'].result).toBe('skipped');
    expect(r.jobs.deploy.result).toBe('success');
    expect(r.jobs.deploy.roles).toEqual([PROD_ROLE]);
    expect(r.calls.filter(touchesDemoOrCandidate)).toEqual([]);
    const line = 'MANUAL BYPASS: skip_demo was used by test-operator in run 4242.';
    expect(r.summary).toContain(line); // run summary page
    const planStep = r.steps.find((s) => s.job === 'plan' && s.ran)!;
    expect(planStep.output).toContain(`::warning title=Demo stage bypassed::${line}`); // annotation on the plan job
    const recorded = r.steps.find((s) => s.job === 'deploy' && s.name === 'Record manual bypass of the demo stage')!;
    expect(recorded.ran).toBe(true);
    expect(recorded.output).toContain(`::warning title=Demo stage bypassed::${line}`); // annotation on the production job
    expect(r.summary).toContain('| Manual bypass (skip_demo) | true |');
  });

  it('is off by default on a manual run: the demo stage runs', () => {
    const r = run({ vars: ENABLED, event: 'workflow_dispatch' });
    expect(r.jobs.plan.outputs.demo).toBe('true');
    expect(r.jobs['deploy-demo'].result).toBe('success');
    expect(r.output).not.toContain('MANUAL BYPASS');
    expect(r.steps.find((s) => s.name === 'Record manual bypass of the demo stage')!.ran).toBe(false);
  });

  it('a push can never carry it', () => {
    const r = run({ vars: ENABLED, event: 'push', inputs: { skip_demo: 'true' } });
    expect(r.jobs.plan.outputs.demo).toBe('true');
    expect(r.jobs['deploy-demo'].result).toBe('success');
  });

  const plan = (env: Record<string, string>) =>
    spawnSync('bash', [path.join(SCRIPTS, 'plan.sh')], { env: { PATH: process.env.PATH!, ...env }, encoding: 'utf8' });

  it('the plan refuses skip_demo outside a manual run, and any value other than true/false; a failed plan stops production', () => {
    const push = plan({ DEMO_DEPLOY_ENABLED: 'true', EVENT_NAME: 'push', SKIP_DEMO: 'true' });
    expect(push.status).toBe(1);
    expect(push.stdout).toMatch(/only be given on a manual run/);
    expect(plan({ DEMO_DEPLOY_ENABLED: 'true', EVENT_NAME: 'workflow_dispatch', SKIP_DEMO: 'yes' }).status).toBe(1);
    expect(String(doc.jobs.deploy.if)).toContain("needs.plan.result == 'success'");
  });

  it('with the stage off it changes nothing and is still recorded', () => {
    const r = run({ event: 'workflow_dispatch', inputs: { skip_demo: 'true' } });
    expect(r.jobs.plan.outputs).toEqual({ demo: 'false', demo_enabled: 'false', skip_demo_used: 'true' });
    expect(r.jobs.deploy.result).toBe('success');
    expect(r.summary).toContain('MANUAL BYPASS');
  });

  it('a value that is set but not exactly "true" leaves the stage off and says so', () => {
    const p = plan({ DEMO_DEPLOY_ENABLED: 'True', EVENT_NAME: 'push' });
    expect(p.status).toBe(0);
    expect(p.stdout).toContain('demo_enabled=false');
    expect(p.stdout).toMatch(/::warning title=Demo stage off::/);
  });
});

describe('demo checks: read-only toward production, quiet, and no public issue', () => {
  const was = yaml.load(fs.readFileSync(HEALTH_BEFORE, 'utf8')) as any;
  const now = yaml.load(fs.readFileSync(HEALTH, 'utf8')) as any;
  const monitor = (state: World, vars: Record<string, string> = {}) =>
    runWorkflow({ workflow: HEALTH, event: 'schedule', state, stub: { 'health-check': 'success' }, vars: { DEMO_HEALTH_CHECK_ENABLED: 'true', ...vars }, env: { SMOKE_RETRIES: '1' } });

  it('the existing production health-check job, schedule, target and permissions are untouched', () => {
    expect(now.jobs['health-check']).toEqual(was.jobs['health-check']);
    expect(now.on ?? now.true).toEqual(was.on ?? was.true);
    expect(now.permissions).toEqual(was.permissions);
    expect(now.env.PROD_URL).toBe(was.env.PROD_URL);
    expect(Object.keys(now.jobs)).toEqual(['health-check', 'demo-health-check']);
  });

  it('the demo health job is behind its own variable and does not run while that is unset', () => {
    expect(now.jobs['demo-health-check'].if).toBe("vars.DEMO_HEALTH_CHECK_ENABLED == 'true'");
    const r = runWorkflow({ workflow: HEALTH, event: 'schedule', state: world(), stub: { 'health-check': 'success' } });
    expect(r.jobs['demo-health-check'].result).toBe('skipped');
    expect(r.calls).toEqual([]);
  });

  it('the demo health job cannot open or comment on an issue: no issue permission, no script step, no token use', () => {
    const job = now.jobs['demo-health-check'];
    expect(job.permissions).toEqual({ contents: 'read' });
    expect(job.steps.map((s: any) => s.uses).filter(Boolean)).toEqual(['actions/checkout@v4']);
    const text = JSON.stringify(job);
    for (const word of ['issues', 'github-script', 'gh issue', 'GITHUB_TOKEN', 'createComment', 'labels']) expect(text).not.toContain(word);
    expect(JSON.stringify(doc.jobs['deploy-demo'])).not.toMatch(/issues|github-script|gh issue/);
  });

  it('switched on, it only reads: GET requests, no sign-in, nothing posted to production, no AI request', () => {
    const state = world();
    state.http[`GET ${DEMO}/api/health`].body.release = 'whatever-is-live';
    const r = monitor(state);
    expect(r.jobs['demo-health-check'].result).toBe('success');
    expect(r.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${DEMO}/api/health`, `GET ${DEMO}/`, `GET ${DEMO}/api/auth/user`, `GET ${DEMO}/api/health/data`, `GET ${PROD}/api/health`,
    ]);
  });

  it('with the signed-in variable on (later), sign-in goes to demo only; production is still never posted to', () => {
    for (const r of [monitor(world(), { DEMO_SIGNED_IN_SMOKE_ENABLED: 'true' }), run({ vars: { ...ENABLED, DEMO_SIGNED_IN_SMOKE_ENABLED: 'true' } })]) {
      const posts = r.calls.filter((c) => c.tool === 'curl' && c.method !== 'GET');
      expect(posts.map((c) => c.url)).toEqual([`${DEMO}/api/demo-login`]);
      expect(r.calls.filter((c) => c.tool === 'curl' && c.url!.startsWith(PROD) && (c.method !== 'GET' || /demo-login/.test(c.url!)))).toEqual([]);
    }
  });

  it('the smoke script contains no request to production other than a GET of its health endpoint', () => {
    const source = fs.readFileSync(path.join(SCRIPTS, 'demo-smoke.sh'), 'utf8');
    const prodLines = source.split('\n').filter((l) => l.includes('$PROD_URL') && l.includes('fetch'));
    expect(prodLines).toEqual(['status=$(fetch GET "$PROD_URL/api/health")']);
    expect(fs.readFileSync(path.join(SCRIPTS, 'verify-prod-demo-off.sh'), 'utf8')).not.toMatch(/curl|fetch|http/);
  });

  it('a failure is a generic annotation: no address, response, count or credential in the output', () => {
    const broken = world();
    broken.http[`GET ${DEMO}/api/health`] = { status: 500, body: { status: 'degraded', secretish: 'RESPONSE-BODY-MARKER', environment: 'demo', demo: true } };
    broken.http[`GET ${DEMO}/api/patients`].body = patients(3);
    for (const r of [monitor(broken, { DEMO_SIGNED_IN_SMOKE_ENABLED: 'true' }), run({ vars: { ...ENABLED, DEMO_SIGNED_IN_SMOKE_ENABLED: 'true' }, state: broken, env: { SMOKE_RETRIES: '1' } })]) {
      const smoke = r.steps.filter((s) => /Demo (environment check|smoke test)/.test(s.name)).map((s) => s.output).join('\n');
      expect(smoke).toMatch(/::error::Demo environment check failed/);
      for (const leak of ['therapybillai.com', 'http', 'RESPONSE-BODY-MARKER', 'degraded', 'cookie', 'demo-user']) expect(smoke).not.toContain(leak);
      expect(smoke).not.toMatch(/\b3\b.*(patient|record|sample)|(patient|record|sample).*\b3\b/);
    }
  });

  it('the smoke script requires a commit to compare outside monitor mode, and refuses identical addresses', () => {
    const p = spawnSync('bash', [path.join(SCRIPTS, 'demo-smoke.sh')], { env: { PATH: process.env.PATH!, DEMO_URL: DEMO, PROD_URL: PROD }, encoding: 'utf8' });
    expect(p.status).not.toBe(0);
    const same = spawnSync('bash', [path.join(SCRIPTS, 'demo-smoke.sh')], { env: { PATH: process.env.PATH!, DEMO_URL: PROD, PROD_URL: PROD, EXPECTED_SHA: SHA }, encoding: 'utf8' });
    expect(same.status).toBe(1);
  });

  it('the canary keeps its current target unless told otherwise, and accepts only the two known hosts', () => {
    const canary = path.join(REPO_ROOT, 'infra', 'canaries', 'therapybill-demo-path', 'apiCanary.js');
    const probe = `
      const Module = require('module'); const load = Module._load;
      Module._load = function (r) { if (r === 'Synthetics') return { executeStep: async () => {} }; if (r === 'SyntheticsLogger') return { info() {} };
        return load.apply(this, arguments); };
      require(${JSON.stringify(canary)});
    `;
    const load = (host?: string) => {
      const env: Record<string, string> = { PATH: process.env.PATH! };
      if (host !== undefined) env.CANARY_TARGET_HOST = host;
      return spawnSync(process.execPath, ['-e', probe], { env, encoding: 'utf8' });
    };
    expect(load().status).toBe(0);
    expect(load('').status).toBe(0);
    expect(load('demo.therapybillai.com').status).toBe(0);
    for (const host of ['evil.example', 'app.therapybillai.com.evil.example', 'demo.therapybillai.com:8443', 'https://demo.therapybillai.com']) {
      const p = load(host);
      expect(p.status).not.toBe(0);
      expect(p.stderr).toMatch(/not one of the hosts this canary may check/);
    }
    const source = fs.readFileSync(canary, 'utf8');
    expect(source).toContain("const DEFAULT_HOST = 'app.therapybillai.com';");
    expect(source).toContain('hostname: HOST');
  });
});
