/**
 * The deploy workflow, run locally against fake `aws`/`curl`/`git` commands
 * (fixtures/deployPipeline). Nothing here reaches a network, a cloud account
 * or a real database: every call lands in a log this file then reads.
 *
 * What it pins:
 *  - demo stage off or unset: production deploys exactly as it did before
 *    the stage existed (same commands, same order, same environment gate)
 *  - demo stage on: one build; demo schema push, rollout and smoke test come
 *    first; production then deploys that same image
 *  - any demo failure leaves production untouched
 *  - the manual bypass works only on a manual run and is recorded
 *  - commit and image-digest checks
 *  - the demo schema push is refused, before anything starts, unless it is
 *    aimed at the demo's own task definition and database secret
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';
import { runWorkflow, REPO_ROOT, type CallRecord, type RunOptions } from './fixtures/deployPipeline/workflowRunner';

const FIXTURES = path.join(__dirname, 'fixtures', 'deployPipeline');
const WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'deploy.yml');
const BEFORE = path.join(FIXTURES, 'deploy.before.yml');
const HEALTH = path.join(REPO_ROOT, '.github', 'workflows', 'health-check.yml');
const HEALTH_BEFORE = path.join(FIXTURES, 'health-check.before.yml');

const SHA = 'c'.repeat(40);
const BUILT = `sha256:${'a'.repeat(64)}`;
const OLD = `sha256:${'0'.repeat(64)}`;
const OTHER = `sha256:${'e'.repeat(64)}`;
const workflowEnv = (yaml.load(fs.readFileSync(WORKFLOW, 'utf8')) as any).env as Record<string, string>;
const PROD = workflowEnv.PROD_URL;
const DEMO = workflowEnv.DEMO_URL;
const ACCOUNT = '000000000000';
const PROD_TD = `arn:aws:ecs:us-east-1:${ACCOUNT}:task-definition/therapybill-app:7`;
const DEMO_TD = `arn:aws:ecs:us-east-1:${ACCOUNT}:task-definition/${workflowEnv.DEMO_TASK_FAMILY}:3`;
const demoSecret = (name: string) => `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:${workflowEnv.DEMO_SECRET_PREFIX}${name}-AbCdEf`;
const prodSecret = (name: string) => `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:therapybill/${name}-AbCdEf`;

const patients = (n: number) => Array.from({ length: n }, (_v, i) => ({ id: i + 1 }));
const INDEX = '<html><body><div id="root"></div><script src="/assets/index-abc.js"></script></body></html>';

/** A healthy fake world: production live on an old image, demo environment present. */
function world() {
  return {
    codebuild: { status: 'SUCCEEDED', digest: BUILT },
    ecr: { latest: OLD },
    builds: 0,
    services: {
      'therapybill-service': {
        taskDefinition: PROD_TD,
        networkConfiguration: { awsvpcConfiguration: { subnets: ['subnet-a', 'subnet-b'], securityGroups: ['sg-prod-app'], assignPublicIp: 'DISABLED' } },
        runningDigests: [OLD, OLD],
      },
      [workflowEnv.DEMO_ECS_SERVICE]: {
        taskDefinition: DEMO_TD,
        networkConfiguration: { awsvpcConfiguration: { subnets: ['subnet-a', 'subnet-b'], securityGroups: ['sg-demo-app'], assignPublicIp: 'DISABLED' } },
        runningDigests: [OLD],
      },
    } as Record<string, any>,
    taskDefs: {
      [PROD_TD]: {
        executionRoleArn: `arn:aws:iam::${ACCOUNT}:role/therapybill-ecs-execution-role`,
        taskRoleArn: `arn:aws:iam::${ACCOUNT}:role/therapybill-ecs-task-role`,
        containerDefinitions: [{ name: 'therapybill-app', image: workflowEnv.IMAGE_URI, environment: [{ name: 'NODE_ENV', value: 'production' }], secrets: [{ name: 'DATABASE_URL', valueFrom: prodSecret('database-url') }] }],
      },
      [DEMO_TD]: {
        executionRoleArn: `arn:aws:iam::${ACCOUNT}:role/${workflowEnv.DEMO_EXECUTION_ROLE}`,
        taskRoleArn: `arn:aws:iam::${ACCOUNT}:role/${workflowEnv.DEMO_TASK_ROLE}`,
        containerDefinitions: [{
          name: 'therapybill-demo-app',
          image: workflowEnv.IMAGE_URI,
          environment: [{ name: 'DEMO_ENVIRONMENT', value: 'true' }, { name: 'DEMO_DATABASE_HOST', value: 'demo-db.invalid' }],
          secrets: [{ name: 'DATABASE_URL', valueFrom: demoSecret('database-url') }, { name: 'SESSION_SECRET', valueFrom: demoSecret('session-secret') }],
        }],
      },
    } as Record<string, any>,
    runTask: {} as Record<string, any>,
    afterRollout: {} as Record<string, any>,
    http: {
      [`GET ${PROD}/api/health`]: { status: 200, body: { status: 'healthy', release: SHA, environment: 'production', demo: false } },
      [`GET ${PROD}/`]: { status: 200, body: INDEX },
      [`GET ${PROD}/login`]: { status: 200, body: INDEX },
      [`GET ${PROD}/api/auth/user`]: { status: 401, body: {} },
      [`GET ${PROD}/assets/index-abc.js`]: { status: 200, body: 'js' },
      [`GET ${PROD}/api/health/data`]: { status: 200, body: { ok: true } },
      [`POST ${PROD}/api/demo-login`]: { status: 404, body: {} },
      [`GET ${DEMO}/api/health`]: { status: 200, body: { status: 'healthy', release: SHA, environment: 'demo', demo: true } },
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

const sig = (c: CallRecord) =>
  c.tool === 'aws'
    ? `aws ${c.service} ${c.op} ${JSON.stringify(c.flags)}`
    : `curl ${c.method} ${c.url}`;
const touchesDemo = (c: CallRecord) => JSON.stringify(c).includes('demo');
const mutations = (calls: CallRecord[]) =>
  calls.filter((c) => c.tool === 'aws' && ['run-task', 'update-service', 'start-build', 'cp'].includes(c.op!));
const target = (c: CallRecord) => c.flags?.service?.[0] ?? c.flags?.['task-definition']?.[0] ?? c.op;
const productionUntouched = (calls: CallRecord[]) => {
  expect(calls.filter((c) => c.job === 'deploy')).toEqual([]);
  expect(mutations(calls).filter((c) => c.flags?.service?.[0] === 'therapybill-service' || c.flags?.['task-definition']?.[0] === PROD_TD)).toEqual([]);
};

describe('demo stage off or unset: production-only, unchanged', () => {
  const before = runWorkflow({ workflow: BEFORE, stub: { verify: 'success' }, state: world(), sha: SHA });

  it('the fixture of the previous workflow deploys production (sanity)', () => {
    expect(before.jobs.deploy.result).toBe('success');
    expect(mutations(before.calls).map((c) => c.op)).toEqual(['cp', 'start-build', 'run-task', 'update-service']);
  });

  for (const [label, vars] of [
    ['unset', {}],
    ['empty', { DEMO_DEPLOY_ENABLED: '' }],
    ['false', { DEMO_DEPLOY_ENABLED: 'false' }],
    ['TRUE (wrong case)', { DEMO_DEPLOY_ENABLED: 'TRUE' }],
    ['1', { DEMO_DEPLOY_ENABLED: '1' }],
    ['yes', { DEMO_DEPLOY_ENABLED: 'yes' }],
    ['" true" (padded)', { DEMO_DEPLOY_ENABLED: ' true' }],
  ] as const) {
    it(`DEMO_DEPLOY_ENABLED ${label}: same commands in the same order as before, nothing aimed at demo`, () => {
      const r = run({ vars: { ...vars } });
      expect(r.jobs.plan.outputs).toEqual({ demo: 'false', demo_enabled: 'false', skip_demo_used: 'false' });
      expect(r.jobs.build.result).toBe('skipped');
      expect(r.jobs['deploy-demo'].result).toBe('skipped');
      expect(r.jobs.deploy.result).toBe('success');
      expect(r.jobs.deploy.environment).toBe('production');
      expect(r.calls.map(sig)).toEqual(before.calls.map(sig));
      expect(r.calls.filter(touchesDemo)).toEqual([]);
      expect(r.calls.every((c) => c.job === 'deploy')).toBe(true);
    });
  }

  it('every production step of the previous workflow is still there, byte for byte, in the same order', () => {
    const was = (yaml.load(fs.readFileSync(BEFORE, 'utf8')) as any).jobs.deploy;
    const now = (yaml.load(fs.readFileSync(WORKFLOW, 'utf8')) as any).jobs.deploy;
    const strip = (s: any) => ({ name: s.name, id: s.id, uses: s.uses, with: s.with, run: s.run });
    const kept = now.steps.filter((s: any) => was.steps.some((w: any) => w.name === s.name));
    expect(kept.map(strip)).toEqual(was.steps.map(strip));
    expect(now.environment).toBe(was.environment);
    expect(now['timeout-minutes']).toBe(was['timeout-minutes']);
    // Steps added for the demo stage run only when it is on (or record the bypass).
    const added = now.steps.filter((s: any) => !was.steps.some((w: any) => w.name === s.name));
    for (const s of added) expect(String(s.if)).toMatch(/needs\.plan\.outputs\.(demo == 'true'|skip_demo_used == 'true')/);
    // The only condition added to an existing step switches off the in-job build when the stage is on.
    for (const s of kept.filter((k: any) => k.if !== undefined)) expect(s.if).toBe("needs.plan.outputs.demo != 'true'");
  });

  it('triggers, concurrency and permissions are unchanged; the only new input is skip_demo, off by default', () => {
    const was = yaml.load(fs.readFileSync(BEFORE, 'utf8')) as any;
    const now = yaml.load(fs.readFileSync(WORKFLOW, 'utf8')) as any;
    const on = (d: any) => d.on ?? d.true;
    expect(on(now).push).toEqual(on(was).push);
    expect(now.concurrency).toEqual(was.concurrency);
    expect(now.permissions).toEqual(was.permissions);
    const { skip_demo, ...rest } = on(now).workflow_dispatch.inputs;
    expect(rest).toEqual(on(was).workflow_dispatch.inputs);
    expect(skip_demo).toMatchObject({ type: 'boolean', default: false, required: false });
    for (const [k, v] of Object.entries(was.env)) expect(now.env[k]).toBe(v);
  });

  it('a failed verify job stops everything, as before', () => {
    const r = run({ stub: { verify: 'failure' } });
    expect(r.jobs.deploy.result).toBe('skipped');
    expect(r.calls).toEqual([]);
  });
});

describe('demo stage on: build once, demo first, then production on the same image', () => {
  const r = run({ vars: ENABLED });

  it('all jobs succeed and production still goes through its environment gate', () => {
    expect(Object.fromEntries(Object.entries(r.jobs).map(([k, v]) => [k, v.result]))).toEqual({
      verify: 'success', plan: 'success', build: 'success', 'deploy-demo': 'success', deploy: 'success',
    });
    expect(r.jobs.deploy.environment).toBe('production');
    expect(r.jobs.build.environment).toBeUndefined();
    expect(r.jobs.build.outputs).toMatchObject({ sha: SHA, digest: BUILT });
  });

  it('the image is built exactly once, and not by the production job', () => {
    const builds = r.calls.filter((c) => c.op === 'start-build');
    expect(builds.map((c) => c.job)).toEqual(['build']);
    expect(r.calls.filter((c) => c.job === 'deploy' && ['cp', 'start-build', 'batch-get-builds'].includes(c.op!))).toEqual([]);
  });

  it('order: build, demo schema push, demo rollout, demo smoke, and only then anything on production', () => {
    expect(mutations(r.calls).map((c) => `${c.job}:${c.op}:${target(c)}`)).toEqual([
      'build:cp:cp',
      'build:start-build:start-build',
      `deploy-demo:run-task:${DEMO_TD}`,
      `deploy-demo:update-service:${workflowEnv.DEMO_ECS_SERVICE}`,
      `deploy:run-task:${PROD_TD}`,
      'deploy:update-service:therapybill-service',
    ]);
    const firstProd = r.calls.findIndex((c) => c.job === 'deploy');
    const lastDemoSmoke = r.calls.map((c) => c.job === 'deploy-demo' && c.tool === 'curl').lastIndexOf(true);
    expect(lastDemoSmoke).toBeGreaterThan(0);
    expect(firstProd).toBeGreaterThan(lastDemoSmoke);
  });

  it('the demo schema push runs the guarded command on the demo task definition with the demo network settings', () => {
    const demo = r.calls.find((c) => c.job === 'deploy-demo' && c.op === 'run-task')!;
    const overrides = JSON.parse(demo.flags!.overrides[0]);
    expect(overrides.containerOverrides[0].command).toEqual(['sh', '-c', 'npm run db:push:demo -- --force']);
    expect(overrides.containerOverrides[0].name).toBe('therapybill-demo-app');
    expect(JSON.parse(demo.flags!['network-configuration'][0]).awsvpcConfiguration.securityGroups).toEqual(['sg-demo-app']);
    expect(demo.flags!['started-by'][0]).toBe('github-deploy-demo-migrate-4242');
    // Production's migration command is the one it has always been.
    const prod = r.calls.find((c) => c.job === 'deploy' && c.op === 'run-task')!;
    const prodCommand = JSON.parse(prod.flags!.overrides[0]).containerOverrides[0].command[2];
    expect(prodCommand).toBe('node -e "$SOAP_DRAFT_DEDUPE_JS" && npm run db:push -- --force');
    expect(JSON.parse(prod.flags!['network-configuration'][0]).awsvpcConfiguration.securityGroups).toEqual(['sg-prod-app']);
  });

  it('production checks the registry tag before it starts and its running tasks after rollout', () => {
    const prod = r.calls.filter((c) => c.job === 'deploy' && c.tool === 'aws').map((c) => c.op);
    expect(prod.indexOf('describe-images')).toBeGreaterThanOrEqual(0);
    expect(prod.indexOf('describe-images')).toBeLessThan(prod.indexOf('run-task'));
    expect(prod.indexOf('list-tasks')).toBeGreaterThan(prod.indexOf('update-service'));
    expect(r.output).toContain(`therapybill-service runs the verified image (${BUILT})`);
    expect(r.output).toContain(`${workflowEnv.DEMO_ECS_SERVICE} runs the verified image (${BUILT})`);
  });

  it('no task definition is registered or chosen by revision: both services roll in place', () => {
    expect(r.calls.filter((c) => /register|deregister/.test(c.op ?? ''))).toEqual([]);
    for (const c of r.calls.filter((x) => x.op === 'update-service')) {
      expect(Object.keys(c.flags!).sort()).toEqual(['cluster', 'force-new-deployment', 'output', 'query', 'service'].filter((k) => k in c.flags!).sort());
      expect(c.flags!['task-definition']).toBeUndefined();
    }
  });

  it('the demo smoke test signs in to demo only, reads only, and never touches an AI route', () => {
    const smoke = r.calls.filter((c) => c.job === 'deploy-demo' && c.tool === 'curl').map((c) => `${c.method} ${c.url}`);
    expect(smoke).toEqual([
      `GET ${DEMO}/api/health`, `GET ${DEMO}/`, `GET ${DEMO}/api/auth/user`, `GET ${DEMO}/api/health/data`,
      `POST ${DEMO}/api/demo-login`, `GET ${DEMO}/api/patients`, `POST ${PROD}/api/demo-login`,
    ]);
    expect(r.calls.filter((c) => c.tool === 'curl' && /assistant|ai\/|soap|generate/i.test(c.url!))).toEqual([]);
  });
});

describe('a failed demo stage never lets production start', () => {
  const cases: Array<[string, (w: World) => void, RegExp]> = [
    ['the image build fails', (w) => { w.codebuild.status = 'FAILED'; }, /image build did not succeed/],
    ['the demo schema push exits non-zero (its own check refused the database)', (w) => { w.runTask[workflowEnv.DEMO_TASK_FAMILY] = { exitCode: 1 }; }, /demo migration failed or was refused/],
    ['the demo schema push ran on a different image', (w) => { w.runTask[workflowEnv.DEMO_TASK_FAMILY] = { imageDigest: OTHER }; }, /image other than the one this run verified/],
    ['the demo schema push task does not start', (w) => { w.runTask[workflowEnv.DEMO_TASK_FAMILY] = { startFails: true }; }, /did not start/],
    ['the demo rollout fails', (w) => { w.services[workflowEnv.DEMO_ECS_SERVICE].updateFails = true; }, /update failed/],
    ['the demo service ends up on another image', (w) => { w.services[workflowEnv.DEMO_ECS_SERVICE].rolloutKeepsOldImage = true; }, /not running only the image this run verified/],
    ['demo reports a different commit', (w) => { w.http[`GET ${DEMO}/api/health`].body.release = 'd'.repeat(40); }, /expected c{40}/],
    ['demo reports an unknown commit', (w) => { w.http[`GET ${DEMO}/api/health`].body.release = 'unknown'; }, /expected c{40}/],
    ['demo does not report itself as the demo environment', (w) => { Object.assign(w.http[`GET ${DEMO}/api/health`].body, { environment: 'production', demo: false }); }, /does not report itself as the demo environment/],
    ['demo is unhealthy', (w) => { w.http[`GET ${DEMO}/api/health`] = { status: 503, body: { status: 'degraded', release: SHA, environment: 'demo', demo: true } }; }, /✗ health/],
    ['demo is unreachable', (w) => { for (const k of Object.keys(w.http)) if (k.includes(DEMO)) w.http[k] = { transportError: true }; }, /✗ health \(HTTP 000\)/],
    ['demo sample sign-in fails', (w) => { w.http[`POST ${DEMO}/api/demo-login`] = { status: 500, body: {} }; }, /✗ sample account sign-in/],
    ['demo has too few sample patients', (w) => { w.http[`GET ${DEMO}/api/patients`].body = patients(5); }, /expected at least 6/],
    ['demo has a payer connection configured', (w) => { w.http[`GET ${DEMO}/api/health/data`].body.checks.stediConfigured.ok = true; }, /payer connection appears to be configured/],
    ['production offers the sample sign-in', (w) => { w.http[`POST ${PROD}/api/demo-login`] = { status: 200, body: { user: { id: 'x' } } }; }, /expected 404/],
  ];
  for (const [label, breakIt, message] of cases) {
    it(label, () => {
      const state = world();
      breakIt(state);
      const r = run({ vars: ENABLED, state, env: { SMOKE_RETRIES: '2' } });
      expect(r.output).toMatch(message);
      expect([r.jobs.build.result, r.jobs['deploy-demo'].result]).toContain('failure');
      expect(r.jobs.deploy.result).toBe('skipped');
      productionUntouched(r.calls);
    });
  }

  it('a skipped (rather than failed) demo job does not count as a pass when the stage is on', () => {
    const doc = yaml.load(fs.readFileSync(WORKFLOW, 'utf8')) as any;
    const cond = String(doc.jobs.deploy.if);
    expect(cond).toContain('!cancelled()');
    expect(cond).toContain("needs.plan.outputs.demo == 'true' && needs.build.result == 'success' && needs.deploy-demo.result == 'success'");
    expect(cond).toContain("needs.plan.outputs.demo == 'false' && needs.build.result == 'skipped' && needs.deploy-demo.result == 'skipped'");
    expect(doc.jobs.deploy.needs).toEqual(['verify', 'plan', 'build', 'deploy-demo']);
    expect(doc.jobs['deploy-demo'].needs).toEqual(['plan', 'build']);
    expect(doc.jobs.build.if).toBe("needs.plan.outputs.demo == 'true'");
    expect(doc.jobs['deploy-demo'].if).toBe("needs.plan.outputs.demo == 'true'");
    for (const job of ['plan', 'build', 'deploy-demo']) expect(doc.jobs[job]['continue-on-error']).toBeUndefined();
  });
});

describe('the demo schema push is refused before anything starts unless it is aimed at the demo', () => {
  const demoTd = (w: World) => w.taskDefs[DEMO_TD];
  const container = (w: World) => demoTd(w).containerDefinitions[0];
  const cases: Array<[string, (w: World) => void, RegExp]> = [
    ['the demo service runs the production task definition', (w) => { w.services[workflowEnv.DEMO_ECS_SERVICE].taskDefinition = PROD_TD; }, /does not run the demo task definition/],
    ['DATABASE_URL comes from the production secret', (w) => { container(w).secrets[0].valueFrom = prodSecret('database-url'); }, /secrets from outside the demo prefix: DATABASE_URL/],
    ['another secret comes from outside the demo prefix', (w) => { container(w).secrets.push({ name: 'STEDI_API_KEY', valueFrom: prodSecret('stedi-api-key') }); }, /outside the demo prefix: STEDI_API_KEY/],
    ['a secret name merely contains the demo prefix later in its path', (w) => { container(w).secrets[0].valueFrom = `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:therapybill/x-${workflowEnv.DEMO_SECRET_PREFIX}database-url`; }, /outside the demo prefix/],
    ['there is no DATABASE_URL secret', (w) => { container(w).secrets.shift(); }, /no DATABASE_URL secret/],
    ['DATABASE_URL is a plain variable', (w) => { container(w).environment.push({ name: 'DATABASE_URL', value: 'postgres://elsewhere.invalid/db' }); }, /DATABASE_URL as a plain variable/],
    ['the demo switch is not set', (w) => { container(w).environment[0].value = 'false'; }, /does not set DEMO_ENVIRONMENT=true/],
    ['the demo database host is not named', (w) => { container(w).environment.pop(); }, /does not name its database host/],
    ['the task definition uses the production execution role', (w) => { demoTd(w).executionRoleArn = w.taskDefs[PROD_TD].executionRoleArn; }, /demo execution role/],
    ['the task definition uses the production task role', (w) => { demoTd(w).taskRoleArn = w.taskDefs[PROD_TD].taskRoleArn; }, /demo task role/],
    ['the task definition uses another image', (w) => { container(w).image = 'example.invalid/other:latest'; }, /image this run built/],
    ['the task definition has a second container', (w) => { demoTd(w).containerDefinitions.push({ name: 'sidecar', image: 'x' }); }, /exactly one container/],
    ['the demo service shares a security group with production', (w) => { w.services[workflowEnv.DEMO_ECS_SERVICE].networkConfiguration.awsvpcConfiguration.securityGroups.push('sg-prod-app'); }, /shares a security group/],
    ['the demo service assigns public addresses', (w) => { w.services[workflowEnv.DEMO_ECS_SERVICE].networkConfiguration.awsvpcConfiguration.assignPublicIp = 'ENABLED'; }, /public addresses/],
    ['the demo service does not exist', (w) => { delete w.services[workflowEnv.DEMO_ECS_SERVICE]; }, /demo service was not found/],
    ['the demo service is not active', (w) => { w.services[workflowEnv.DEMO_ECS_SERVICE].status = 'INACTIVE'; }, /demo service was not found/],
  ];
  for (const [label, breakIt, message] of cases) {
    it(label, () => {
      const state = world();
      breakIt(state);
      const r = run({ vars: ENABLED, state });
      expect(r.output).toMatch(/Demo migration refused/);
      expect(r.output).toMatch(message);
      expect(r.output).toContain('Nothing was started.');
      // No task of any kind was started and no service was rolled, demo or production.
      expect(r.calls.filter((c) => ['run-task', 'update-service'].includes(c.op!))).toEqual([]);
      expect(r.calls.filter((c) => c.tool === 'curl')).toEqual([]);
      expect(r.jobs['deploy-demo'].result).toBe('failure');
      expect(r.jobs.deploy.result).toBe('skipped');
      productionUntouched(r.calls);
    });
  }

  it('the scripts refuse a demo service name equal to the production service name', () => {
    for (const script of ['demo-migrate.sh', 'demo-rollout.sh']) {
      const env = { ...process.env, ...workflowEnv, DEMO_ECS_SERVICE: 'therapybill-service', PROD_ECS_SERVICE: 'therapybill-service', EXPECTED_DIGEST: BUILT, RUN_ID: '1', PATH: `${path.join(FIXTURES, 'bin')}:${process.env.PATH}`, FAKE_STATE: '/nonexistent', FAKE_LOG: '/nonexistent' };
      const p = spawnSync('bash', [path.join(REPO_ROOT, 'scripts', 'deploy', script)], { env, encoding: 'utf8' });
      expect(p.status).toBe(1);
      expect(p.stdout).toMatch(/is the production service name/);
    }
  });
});

describe('commit and image checks', () => {
  it('production refuses when the registry tag moved after the demo stage verified it', () => {
    const state = world();
    state.afterRollout[workflowEnv.DEMO_ECS_SERVICE] = { ecr: { latest: OTHER } };
    // demo itself still runs the built image; only the tag moved afterwards
    state.services[workflowEnv.DEMO_ECS_SERVICE].rolloutKeepsOldImage = true;
    state.services[workflowEnv.DEMO_ECS_SERVICE].runningDigests = [BUILT];
    const r = run({ vars: ENABLED, state });
    expect(r.jobs['deploy-demo'].result).toBe('success');
    expect(r.jobs.deploy.result).toBe('failure');
    expect(r.output).toMatch(/no longer points at the image this run verified/);
    expect(mutations(r.calls).filter((c) => c.job === 'deploy')).toEqual([]);
  });

  it('the registry check fails when the tag points at any other image', () => {
    const script = spawnSync('bash', [path.join(REPO_ROOT, 'scripts', 'deploy', 'verify-image.sh'), 'registry'], {
      env: { ...process.env, EXPECTED_DIGEST: BUILT, ECR_REPOSITORY: 'r', IMAGE_TAG: 'latest', PATH: `${path.join(FIXTURES, 'bin')}:${process.env.PATH}`, FAKE_STATE: writeState(world()), FAKE_LOG: '/dev/null' },
      encoding: 'utf8',
    });
    expect(script.status).toBe(1); // world() starts with the tag on the OLD image
    expect(script.stdout).toMatch(/no longer points at the image this run verified/);
  });

  it('production fails if its tasks end up on an image other than the verified one', () => {
    const state = world();
    state.services['therapybill-service'].rolloutKeepsOldImage = true;
    const r = run({ vars: ENABLED, state });
    expect(r.jobs.deploy.result).toBe('failure');
    expect(r.output).toMatch(/therapybill-service is not running only the image this run verified/);
  });

  it('production refuses a commit other than the one the demo stage built', () => {
    const r = run({ vars: ENABLED, shaByJob: { deploy: 'f'.repeat(40) } });
    expect(r.jobs['deploy-demo'].result).toBe('success');
    expect(r.jobs.deploy.result).toBe('failure');
    expect(r.output).toMatch(/different commit from the one the demo stage verified/);
    expect(r.calls.filter((c) => c.job === 'deploy')).toEqual([]);
  });

  it('the demo job refuses a commit other than the one that was built', () => {
    const r = run({ vars: ENABLED, shaByJob: { 'deploy-demo': 'f'.repeat(40) } });
    expect(r.jobs['deploy-demo'].result).toBe('failure');
    expect(r.jobs.deploy.result).toBe('skipped');
    expect(r.calls.filter((c) => c.job === 'deploy-demo')).toEqual([]);
    productionUntouched(r.calls);
  });

  it('verify-image refuses a missing or malformed digest instead of comparing against nothing', () => {
    for (const digest of ['', 'latest', 'sha256:abc']) {
      const p = spawnSync('bash', [path.join(REPO_ROOT, 'scripts', 'deploy', 'verify-image.sh'), 'registry'], {
        env: { ...process.env, EXPECTED_DIGEST: digest, ECR_REPOSITORY: 'r', IMAGE_TAG: 'latest' }, encoding: 'utf8',
      });
      expect(p.status).not.toBe(0);
    }
  });

  it('every job checks out the same ref expression', () => {
    const doc = yaml.load(fs.readFileSync(WORKFLOW, 'utf8')) as any;
    const refs = Object.values<any>(doc.jobs).flatMap((j) => j.steps.filter((s: any) => String(s.uses).startsWith('actions/checkout')).map((s: any) => s.with?.ref));
    expect(refs.length).toBe(5);
    expect(new Set(refs)).toEqual(new Set(['${{ github.event.inputs.sha || github.sha }}']));
  });
});

describe('manual bypass (skip_demo)', () => {
  it('on a manual run with the stage on: demo is skipped, production deploys, and the bypass is recorded in three places', () => {
    const r = run({ vars: ENABLED, event: 'workflow_dispatch', inputs: { skip_demo: 'true' } });
    expect(r.jobs.plan.outputs).toEqual({ demo: 'false', demo_enabled: 'true', skip_demo_used: 'true' });
    expect(r.jobs.build.result).toBe('skipped');
    expect(r.jobs['deploy-demo'].result).toBe('skipped');
    expect(r.jobs.deploy.result).toBe('success');
    expect(r.calls.filter(touchesDemo)).toEqual([]);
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
    spawnSync('bash', [path.join(REPO_ROOT, 'scripts', 'deploy', 'plan.sh')], { env: { PATH: process.env.PATH!, ...env }, encoding: 'utf8' });

  it('the plan refuses skip_demo outside a manual run, and any value other than true/false', () => {
    const push = plan({ DEMO_DEPLOY_ENABLED: 'true', EVENT_NAME: 'push', SKIP_DEMO: 'true' });
    expect(push.status).toBe(1);
    expect(push.stdout).toMatch(/only be given on a manual run/);
    const odd = plan({ DEMO_DEPLOY_ENABLED: 'true', EVENT_NAME: 'workflow_dispatch', SKIP_DEMO: 'yes' });
    expect(odd.status).toBe(1);
  });

  it('a failed plan stops production', () => {
    const doc = yaml.load(fs.readFileSync(WORKFLOW, 'utf8')) as any;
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

function writeState(state: unknown): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-state-')), 'state.json');
  fs.writeFileSync(file, JSON.stringify(state));
  return file;
}

describe('staged monitoring cutover: current checks unchanged while demo is dark', () => {
  const was = yaml.load(fs.readFileSync(HEALTH_BEFORE, 'utf8')) as any;
  const now = yaml.load(fs.readFileSync(HEALTH, 'utf8')) as any;

  it('the existing health-check job, schedule, target and permissions are untouched', () => {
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

  it('switched on, it checks the demo host without a commit comparison and makes no AI request', () => {
    const state = world();
    state.http[`GET ${DEMO}/api/health`].body.release = 'whatever-is-live';
    const r = runWorkflow({ workflow: HEALTH, event: 'schedule', state, stub: { 'health-check': 'success' }, vars: { DEMO_HEALTH_CHECK_ENABLED: 'true' } });
    expect(r.jobs['demo-health-check'].result).toBe('success');
    expect(r.calls.every((c) => c.tool === 'curl')).toBe(true);
    expect(r.calls.filter((c) => /assistant|soap|generate/i.test(c.url!))).toEqual([]);
    const broken = world();
    broken.http[`GET ${DEMO}/api/patients`].body = [];
    const bad = runWorkflow({ workflow: HEALTH, event: 'schedule', state: broken, stub: { 'health-check': 'success' }, vars: { DEMO_HEALTH_CHECK_ENABLED: 'true' }, env: { SMOKE_RETRIES: '1' } });
    expect(bad.jobs['demo-health-check'].result).toBe('failure');
  });

  it('the smoke script requires a commit to compare outside monitor mode', () => {
    const p = spawnSync('bash', [path.join(REPO_ROOT, 'scripts', 'deploy', 'demo-smoke.sh')], { env: { PATH: process.env.PATH!, DEMO_URL: DEMO, PROD_URL: PROD }, encoding: 'utf8' });
    expect(p.status).not.toBe(0);
    const same = spawnSync('bash', [path.join(REPO_ROOT, 'scripts', 'deploy', 'demo-smoke.sh')], { env: { PATH: process.env.PATH!, DEMO_URL: PROD, PROD_URL: PROD, EXPECTED_SHA: SHA }, encoding: 'utf8' });
    expect(same.status).toBe(1);
    expect(same.stdout).toMatch(/demo address is the production address/);
  });

  it('the canary keeps its current target unless told otherwise, and accepts only the two known hosts', () => {
    const canary = path.join(REPO_ROOT, 'infra', 'canaries', 'therapybill-demo-path', 'apiCanary.js');
    const probe = `
      const Module = require('module'); const load = Module._load;
      Module._load = function (r) { if (r === 'Synthetics') return { executeStep: async () => {} }; if (r === 'SyntheticsLogger') return { info() {} };
        if (r === 'https') return { request: (o) => { console.log('HOST=' + o.hostname); process.exit(0); } };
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
