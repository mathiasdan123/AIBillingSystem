/**
 * A small local stand-in for the workflow runner, for tests only.
 *
 * It reads a workflow file, decides which jobs run from their `needs` and
 * `if` the way the hosted runner does, and executes each step's `run`
 * script with bash. `uses:` steps (checkout, credentials) are not executed.
 * The `aws`, `curl`, `git`, `zip` and `sleep` commands on PATH are the fakes
 * in ./bin, so nothing leaves the machine.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';

export const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const FAKE_BIN = path.join(__dirname, 'bin');

type Ctx = Record<string, any>;

function tokenize(src: string): string[] {
  const tokens: string[] = [];
  const re = /^\s*('(?:[^']|'')*'|==|!=|&&|\|\||[()!]|[A-Za-z_][A-Za-z0-9_.\-]*)/;
  let rest = src;
  while (rest.trim() !== '') {
    const m = re.exec(rest);
    if (!m) throw new Error(`cannot parse expression: ${src}`);
    tokens.push(m[1]);
    rest = rest.slice(m[0].length);
  }
  return tokens;
}

/** Evaluates the subset of workflow expressions these workflows use. */
export function evaluate(src: string, ctx: Ctx): any {
  const tokens = tokenize(src);
  let i = 0;
  const truthy = (v: any) => !(v === '' || v === null || v === undefined || v === false || v === 0);
  const lookup = (name: string) => {
    let cur: any = ctx;
    for (const part of name.split('.')) cur = cur == null ? undefined : cur[part];
    return cur === undefined || cur === null ? '' : cur;
  };
  const primary = (): any => {
    const t = tokens[i++];
    if (t === '(') { const v = or(); i++; return v; }
    if (t === '!') return !truthy(primary());
    if (t.startsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
    if (t === 'true') return true;
    if (t === 'false') return false;
    if (tokens[i] === '(') {
      i += 2;
      if (!(t in ctx.__status)) throw new Error(`unsupported function ${t}`);
      return ctx.__status[t];
    }
    return lookup(t);
  };
  const same = (a: any, b: any) => (typeof a === typeof b ? a === b : String(a) === String(b));
  const cmp = (): any => {
    const left = primary();
    if (tokens[i] === '==') { i++; return same(left, primary()); }
    if (tokens[i] === '!=') { i++; return !same(left, primary()); }
    return left;
  };
  const and = (): any => { let v = cmp(); while (tokens[i] === '&&') { i++; const r = cmp(); v = truthy(v) ? r : v; } return v; };
  const or = (): any => { let v = and(); while (tokens[i] === '||') { i++; const r = and(); v = truthy(v) ? v : r; } return v; };
  const value = or();
  if (i !== tokens.length) throw new Error(`trailing tokens in expression: ${src}`);
  return value;
}

const interpolate = (text: string, ctx: Ctx) =>
  text.replace(/\$\{\{([\s\S]*?)\}\}/g, (_m, expr) => {
    const v = evaluate(expr, ctx);
    return v === true ? 'true' : v === false ? 'false' : String(v);
  });
const bare = (cond: string) => cond.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, '$1');
const usesStatusFunction = (cond: string) => /\b(success|failure|cancelled|always)\(\)/.test(cond);

export interface StepRecord { job: string; name: string; ran: boolean; ok: boolean; output: string; role?: string }
export interface CallRecord {
  tool: 'aws' | 'curl' | 'skopeo' | 'build'; job: string; serviceRole?: string; needs?: string[]; role?: string | null; denied?: string;
  service?: string; op?: string; flags?: Record<string, string[]>; positional?: string[];
  method?: string; url?: string; data?: string | null; src?: string; dest?: string;
  productionWouldPull?: string; productionTaskDefinition?: string;
}
export interface RunResult {
  jobs: Record<string, { result: 'success' | 'failure' | 'skipped'; outputs: Record<string, string>; environment?: string; roles: string[] }>;
  finalState: any;
  steps: StepRecord[];
  calls: CallRecord[];
  summary: string;
  output: string;
}
export interface RunOptions {
  workflow: string; // path to the workflow file
  event?: 'push' | 'workflow_dispatch' | 'schedule';
  inputs?: Record<string, string>;
  vars?: Record<string, string>;
  state: unknown;
  /** Jobs not executed; given a fixed result instead (e.g. the test/typecheck job). */
  stub?: Record<string, 'success' | 'failure'>;
  sha?: string;
  /** The commit a job's checkout lands on, when it should differ from `sha`. */
  shaByJob?: Record<string, string>;
  env?: Record<string, string>;
  /** The run is cancelled once this job has finished. */
  cancelAfter?: string;
}

export function runWorkflow(opts: RunOptions): RunResult {
  const doc = yaml.load(fs.readFileSync(opts.workflow, 'utf8')) as any;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-pipeline-'));
  fs.symlinkSync(path.join(REPO_ROOT, 'scripts'), path.join(work, 'scripts'));
  const statePath = path.join(work, 'state.json');
  const logPath = path.join(work, 'calls.log');
  const summaryPath = path.join(work, 'summary.md');
  fs.writeFileSync(statePath, JSON.stringify(opts.state));
  fs.writeFileSync(logPath, '');
  fs.writeFileSync(summaryPath, '');
  const sha = opts.sha ?? 'c'.repeat(40);
  const event = opts.event ?? 'push';
  const github = {
    event_name: event,
    sha,
    actor: 'test-operator',
    run_id: '4242',
    run_attempt: '1',
    event: { inputs: event === 'workflow_dispatch' ? { sha: '', skip_demo: 'false', ...(opts.inputs ?? {}) } : {} },
  };
  const result: RunResult = { jobs: {}, steps: [], calls: [], summary: '', output: '', finalState: null };
  let cancelled = false;
  const needsCtx: Ctx = {};

  try {
    for (const [jobName, job] of Object.entries<any>(doc.jobs)) {
      const needs: string[] = job.needs ? (Array.isArray(job.needs) ? job.needs : [job.needs]) : [];
      const needed = needs.map((n) => result.jobs[n]?.result);
      const jobNeeds: Ctx = Object.fromEntries(needs.map((n) => [n, needsCtx[n]]));
      const base: Ctx = { github, vars: opts.vars ?? {}, env: doc.env ?? {}, needs: jobNeeds };
      const status = {
        success: needed.every((r) => r === 'success'),
        failure: needed.some((r) => r === 'failure'),
        cancelled,
        always: true,
      };
      let runs: boolean;
      if (job.if === undefined) runs = status.success && !cancelled;
      else {
        const cond = bare(String(job.if));
        const value = evaluate(cond, { ...base, __status: status });
        runs = Boolean(value) && value !== '' && (usesStatusFunction(cond) || (status.success && !cancelled));
      }
      if (!runs) {
        result.jobs[jobName] = { result: 'skipped', outputs: {}, environment: job.environment, roles: [] };
        needsCtx[jobName] = { result: 'skipped', outputs: {} };
        continue;
      }
      if (opts.stub && jobName in opts.stub) {
        result.jobs[jobName] = { result: opts.stub[jobName], outputs: {}, environment: job.environment, roles: [] };
        needsCtx[jobName] = { result: opts.stub[jobName], outputs: {} };
        if (opts.cancelAfter === jobName) cancelled = true;
        continue;
      }

      const stepsCtx: Ctx = {};
      let failed = false;
      let role = '';
      const roles: string[] = [];
      for (const step of job.steps as any[]) {
        const name = step.name ?? step.uses ?? 'step';
        const stepStatus = { success: !failed, failure: failed, cancelled: false, always: true };
        const ctx: Ctx = { ...base, steps: stepsCtx, __status: stepStatus };
        let stepRuns: boolean;
        if (step.if === undefined) stepRuns = !failed;
        else {
          const cond = bare(String(step.if));
          stepRuns = Boolean(evaluate(cond, ctx)) && (usesStatusFunction(cond) || !failed);
        }
        if (stepRuns && String(step.uses ?? '').startsWith('aws-actions/configure-aws-credentials')) {
          // The job now holds this role's credentials, replacing any earlier ones.
          role = interpolate(String(step.with['role-to-assume']), ctx).split('/').pop() ?? '';
          roles.push(role);
        }
        if (!stepRuns || step.uses) {
          result.steps.push({ job: jobName, name, ran: false, ok: true, output: '', role });
          continue;
        }
        const outputPath = path.join(work, `out-${jobName}-${result.steps.length}`);
        fs.writeFileSync(outputPath, '');
        const env: Record<string, string> = {
          PATH: `${FAKE_BIN}:${process.env.PATH}`,
          HOME: process.env.HOME ?? work,
          GITHUB_OUTPUT: outputPath,
          GITHUB_STEP_SUMMARY: summaryPath,
          RUNNER_TEMP: work,
          FAKE_STATE: statePath,
          FAKE_LOG: logPath,
          FAKE_JOB: jobName,
          FAKE_ROLE: role,
          FAKE_GIT_SHA: opts.shaByJob?.[jobName] ?? sha,
          ...(opts.env ?? {}),
        };
        for (const source of [doc.env, job.env, step.env]) {
          for (const [k, v] of Object.entries<any>(source ?? {})) env[k] = interpolate(String(v), ctx);
        }
        const proc = spawnSync('bash', ['-e', '-c', interpolate(String(step.run), ctx)], { cwd: work, env, encoding: 'utf8' });
        const output = `${proc.stdout ?? ''}${proc.stderr ?? ''}`;
        const ok = proc.status === 0;
        result.steps.push({ job: jobName, name, ran: true, ok, output, role });
        result.output += output;
        if (!ok) failed = true;
        if (step.id) {
          const outputs: Record<string, string> = {};
          for (const line of fs.readFileSync(outputPath, 'utf8').split('\n')) {
            const eq = line.indexOf('=');
            if (eq > 0) outputs[line.slice(0, eq)] = line.slice(eq + 1);
          }
          stepsCtx[step.id] = { outputs };
        }
      }
      const outputs: Record<string, string> = {};
      const outCtx: Ctx = { ...base, steps: stepsCtx, __status: { success: !failed, failure: failed, cancelled: false, always: true } };
      for (const [k, v] of Object.entries<any>(job.outputs ?? {})) outputs[k] = interpolate(String(v), outCtx);
      const jobResult = failed ? 'failure' : 'success';
      result.jobs[jobName] = { result: jobResult, outputs, environment: job.environment, roles };
      needsCtx[jobName] = { result: jobResult, outputs };
      if (opts.cancelAfter === jobName) cancelled = true;
    }
    result.calls = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    result.summary = fs.readFileSync(summaryPath, 'utf8');
    result.finalState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  return result;
}
