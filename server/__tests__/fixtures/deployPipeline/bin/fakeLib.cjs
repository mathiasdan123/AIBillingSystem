// Shared by the fake aws and skopeo commands: state, call log, and a small
// evaluator for the role statements in ../policies.json.
const fs = require('fs');
const path = require('path');

const REGION = 'us-east-1';
const ACCOUNT = '773320320189';
const PROD_REPOSITORY = 'therapybill-app';
const PROD_SERVICE = 'therapybill-service';
const policies = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'policies.json'), 'utf8'));

const arn = {
  project: (name) => `arn:aws:codebuild:${REGION}:${ACCOUNT}:project/${name}`,
  repository: (name) => `arn:aws:ecr:${REGION}:${ACCOUNT}:repository/${name}`,
  task: (cluster, id) => `arn:aws:ecs:${REGION}:${ACCOUNT}:task/${cluster}/${id}`,
  secret: (id) => (id.startsWith('arn:') ? id : `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${id}`),
  service: (cluster, name) => `arn:aws:ecs:${REGION}:${ACCOUNT}:service/${cluster}/${name}`,
  cluster: (name) => `arn:aws:ecs:${REGION}:${ACCOUNT}:cluster/${name}`,
  taskDefinitionPrefix: `arn:aws:ecs:${REGION}:${ACCOUNT}:task-definition/`,
};

const readState = () => JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'));
const writeState = (state) => fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(state));

/** What a production task starting right now would pull. */
const resolveImage = (state, image) => {
  if (image.includes('@')) return image.split('@')[1];
  const [repoPath, tag] = image.split(':');
  return state.ecr[repoPath.split('/').pop()].tags[tag || 'latest'];
};
const productionWouldPull = (state) =>
  resolveImage(state, state.taskDefs[state.services[PROD_SERVICE].taskDefinition].containerDefinitions[0].image);
const restartOneProductionTask = (state) => {
  state.services[PROD_SERVICE].runningDigests[0] = productionWouldPull(state);
  state.productionRestarts = (state.productionRestarts || 0) + 1;
};
const putTag = (state, repository, tag, digest) => {
  const r = state.ecr[repository];
  r.tags[tag] = digest;
  if (!r.digests.includes(digest)) r.digests.push(digest);
};

const log = (entry, state) => {
  if (!process.env.FAKE_LOG || process.env.FAKE_LOG === '/dev/null') return;
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({
    ...entry,
    job: process.env.FAKE_JOB,
    role: process.env.FAKE_ROLE || null,
    // snapshot BEFORE this call takes effect
    productionWouldPull: state.services ? productionWouldPull(state) : null,
    productionTaskDefinition: state.services ? state.services[PROD_SERVICE].taskDefinition : null,
  }) + '\n');
};

const glob = (pattern, value) =>
  new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(value);
const matches = (statement, need) => {
  if (statement.Action && !statement.Action.some((a) => glob(a, need.action))) return false;
  if (statement.NotAction && statement.NotAction.some((a) => glob(a, need.action))) return false;
  if (statement.Resource && !statement.Resource.some((r) => glob(r, need.resource))) return false;
  if (statement.NotResource && statement.NotResource.some((r) => glob(r, need.resource))) return false;
  const clusterCondition = statement.Condition && statement.Condition.ArnEquals && statement.Condition.ArnEquals['ecs:cluster'];
  if (clusterCondition && arn.cluster(need.cluster) !== clusterCondition) return false;
  return true;
};
/** Roles not in policies.json (the unchanged production role, or none) are not modelled. */
const allowed = (role, need) => {
  if (!role || !policies[role]) return true;
  const statements = policies[role].statements;
  if (statements.some((s) => s.Effect === 'Deny' && matches(s, need))) return false;
  return statements.some((s) => s.Effect === 'Allow' && matches(s, need));
};

module.exports = { arn, readState, writeState, resolveImage, productionWouldPull, restartOneProductionTask, putTag, log, allowed, policies, PROD_REPOSITORY, PROD_SERVICE };
