/**
 * CI: the Stedi test-mode step does not start on a draft pull request, so
 * it is never given the test key and makes no call. Every other event runs
 * it as before. Checked from the workflow file; nothing here runs the step.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';

const file = path.resolve(__dirname, '..', '..', '.github', 'workflows', 'ci.yml');
const text = fs.readFileSync(file, 'utf8');
const workflow = yaml.load(text) as any;
const steps: any[] = workflow.jobs.build.steps;
const stedi = steps.find((step) => step.name === 'Stedi test-mode end-to-end');

/**
 * The step's condition, evaluated for one event. The expression uses only
 * `!=`, `==`, `||` and two context values, which mean the same in
 * JavaScript for the values used here (strings and real booleans; the
 * right-hand side is not reached for events that are not pull requests).
 */
function stepRuns(github: { event_name: string; event: { pull_request?: { draft: boolean } } }): boolean {
  const expression = String(stedi.if).replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  expect(expression).toMatch(/^[\w.'\s!=|]+$/);
  // eslint-disable-next-line no-new-func
  return Boolean(new Function('github', `return (${expression.replace(/github\.event\.pull_request\.draft/g, 'github.event.pull_request?.draft')});`)(github));
}

describe('CI: Stedi test-mode step and draft pull requests', () => {
  it('the condition is on the step itself, and is exactly this', () => {
    expect(stedi.if).toBe("${{ github.event_name != 'pull_request' || github.event.pull_request.draft == false }}");
    expect(stedi.run).toBe('npm run test:stedi-e2e');
  });

  it('a draft pull request skips it; everything else runs it', () => {
    expect(stepRuns({ event_name: 'pull_request', event: { pull_request: { draft: true } } })).toBe(false);
    expect(stepRuns({ event_name: 'pull_request', event: { pull_request: { draft: false } } })).toBe(true);
    for (const event_name of ['push', 'schedule', 'workflow_dispatch']) {
      expect(stepRuns({ event_name, event: {} }), event_name).toBe(true);
    }
  });

  it('the test key is given to that step only: not to the job, the workflow, or any other step', () => {
    expect(Object.keys(stedi.env).sort()).toEqual(['STEDI_E2E_FULL', 'STEDI_TEST_API_KEY']);
    expect(stedi.env.STEDI_TEST_API_KEY).toBe('${{ secrets.STEDI_TEST_API_KEY }}');
    const elsewhere = JSON.stringify({
      env: workflow.env ?? null,
      jobs: Object.fromEntries(Object.entries(workflow.jobs).map(([name, job]: [string, any]) => [
        name,
        { env: job.env ?? null, services: job.services ?? null, steps: job.steps.filter((step: any) => step !== stedi) },
      ])),
    });
    expect(elsewhere).not.toMatch(/STEDI/i);
    expect(elsewhere).not.toMatch(/secrets\./);
    // In the file as text: one reference to the secret, and it is inside that step.
    expect(text.match(/secrets\.STEDI_TEST_API_KEY/g)).toHaveLength(1);
  });

  it('nothing else about the step or the triggers changed', () => {
    const on = workflow.on ?? workflow.true;
    expect(Object.keys(on).sort()).toEqual(['pull_request', 'push', 'schedule', 'workflow_dispatch']);
    expect(on.pull_request).toEqual({ branches: ['main'] });
    expect(on.push).toEqual({ branches: ['main'] });
    expect(on.schedule).toEqual([{ cron: '0 7 * * 1' }]);
    expect(stedi.env.STEDI_E2E_FULL).toBe("${{ (github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.stedi_e2e_full)) && '1' || '' }}");
    expect(Object.keys(stedi).sort()).toEqual(['env', 'if', 'name', 'run']);
  });
});
