'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { evaluateAuthor, evaluatePullRequest } = require('./policy.cjs');

const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const event = { number: 7, head: { sha: head } };
const repository = { owner: 'example', repo: 'project' };
const bot = { login: 'mx-io-idp-bot[bot]', type: 'Bot' };

function mockGithub(files, options = {}) {
  let calls = 0;
  const pull = { state: 'open', head: { sha: head }, base: { sha: base },
    changed_files: files.length, user: bot, ...options.pull };
  return {
    rest: { pulls: {
      async get() {
        calls++;
        return { data: calls === 1 ? pull : { ...pull, ...options.after } };
      },
      async listFiles({ page, per_page }) {
        assert.equal(per_page, 100);
        return { data: options.page ? options.page(page) : files.slice((page - 1) * 100, page * 100) };
      }
    } }
  };
}

test('ordinary changes retain approved bot and legacy Dependabot identity behavior', async () => {
  for (const [user, isDependabot] of [
    [{ login: 'dependabot[bot]' }, 'true'],
    [{ login: 'mx-io-idp-bot[bot]', type: 'Bot' }, 'false'],
    [{ login: 'mx-io-idp-bot', type: 'Bot' }, 'false']
  ]) {
    const result = await evaluatePullRequest(mockGithub([{ filename: 'package-lock.json' }], {
      pull: { user }
    }), repository, event);
    assert.equal(result.is_dependabot, isDependabot);
    assert.equal(result.is_eligible_author, 'true');
    assert.equal(result.auto_merge_allowed, 'true');
    assert.equal(result.policy_code, 'eligible_author');
  }
  for (const user of [undefined, null, {}, { login: 'someone' },
    { login: 'mx-io-idp-bot', type: 'User' }, { login: 'dependabot' }]) {
    assert.equal(evaluateAuthor(user, [{ filename: 'main.tf' }]).auto_merge_allowed, 'false');
  }
});

test('workload configuration and renames block both approved bots irrespective of branch', async () => {
  for (const file of [
    { filename: 'workload.json' },
    { filename: 'nested/WORKLOAD.YAML' },
    { filename: 'terraform/workloads/misc/talkwithtiles.json' },
    { filename: 'terraform/workloads/platform/main.tf' },
    { filename: 'terraform/workloads/team\nprod/main.tf' },
    { filename: 'terraform/workloads/team/main\u2028prod.yaml' },
    { filename: 'moved.json', status: 'renamed', previous_filename: 'workload.json' },
    { filename: 'moved.tf', status: 'renamed', previous_filename: 'terraform/workloads/team\rprod/main.tf' },
    { filename: 'workload.yml', status: 'renamed', previous_filename: 'other.yml' }
  ]) {
    for (const user of [bot, { login: 'mx-io-idp-bot', type: 'Bot' }, { login: 'dependabot[bot]' }]) {
      const result = await evaluatePullRequest(mockGithub([file], { pull: { user } }), repository, event);
      assert.equal(result.is_eligible_author, 'true');
      assert.equal(result.auto_merge_allowed, 'false', JSON.stringify(file));
      assert.equal(result.policy_code, 'workload_configuration');
    }
  }
  assert.equal(evaluateAuthor(bot, [{ filename: 'docs/workload.json.md' }]).auto_merge_allowed, 'true');
});

test('all pages are inspected and incomplete or ambiguous evidence fails closed', async () => {
  const files = Array.from({ length: 101 }, (_, i) => ({ filename: `src/file-${i}.txt` }));
  files[100] = { filename: 'workload.json' };
  assert.equal((await evaluatePullRequest(mockGithub(files), repository, event)).auto_merge_allowed, 'false');
  for (const github of [
    mockGithub(files, { page: page => page === 1 ? files.slice(0, 100) : [] }),
    mockGithub([{ filename: 'x', status: 'renamed' }]),
    mockGithub([{ filename: 'x' }, { filename: 'x' }]),
    mockGithub([], { pull: { changed_files: 3001 } }),
    mockGithub([{ filename: 'x' }], { after: { head: { sha: 'c'.repeat(40) } } }),
    mockGithub([{ filename: 'x' }], { after: { base: { sha: 'c'.repeat(40) } } }),
    mockGithub([{ filename: 'x' }], { after: { changed_files: 2 } })
  ]) {
    await assert.rejects(evaluatePullRequest(github, repository, event));
  }
  await assert.rejects(evaluatePullRequest(mockGithub([{ filename: 'x' }]), repository,
    { number: 7, head: { sha: 'c'.repeat(40) } }));
  const unavailable = mockGithub([{ filename: 'x' }]);
  unavailable.rest.pulls.listFiles = async () => { throw new Error('API unavailable'); };
  await assert.rejects(evaluatePullRequest(unavailable, repository, event), /API unavailable/);
});

test('action script uses live GitHub evidence and preserves compatibility outputs', async () => {
  const action = fs.readFileSync(path.join(__dirname, 'action.yml'), 'utf8');
  const match = action.match(/        script: \|\r?\n((?:          .*\r?\n)+)/);
  assert.ok(match, 'action script must be present');
  const script = match[1].split(/\r?\n/).map(line => line.slice(10)).join('\n');
  const run = new (Object.getPrototypeOf(async function () {}).constructor)(
    'require', 'context', 'core', 'process', 'github', script
  );
  const outputs = {};
  await run(require, { repo: repository, payload: { pull_request: event } },
    { info() {}, setOutput(name, value) { outputs[name] = value; } },
    { env: { POLICY_ACTION_PATH: __dirname } }, mockGithub([{ filename: 'workload.json' }]));
  assert.equal(outputs.auto_merge_allowed, 'false');
  assert.equal(outputs.update_type, 'unknown');
  assert.equal(outputs.dependency_names, 'unknown');
  assert.equal(outputs.major_label_applied, 'false');
});

test('consumer authorizes only auto_merge_allowed without bypassing checks', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'dependabot-automerge.yml'), 'utf8');
  assert.match(workflow, /pull-requests: read/);
  assert.match(workflow, /needs\.auto-merge-policy\.outputs\.auto_merge_allowed == 'true'/);
  assert.match(workflow, /gh pr merge --auto --squash --match-head-commit/);
  assert.doesNotMatch(workflow, /--admin/);
});
