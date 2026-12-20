'use strict';

function isWorkloadConfiguration(path) {
  const normalized = path.toLowerCase();
  return /(^|\/)workload\.(json|ya?ml)$/.test(normalized) ||
    /(^|\/)terraform\/workloads\/[\s\S]+\.(json|ya?ml|tf|tfvars|toml)$/.test(normalized);
}

function evaluateAuthor(user, files) {
  const login = user?.login;
  const isDependabot = login === 'dependabot[bot]';
  const isStandardsBot = login === 'mx-io-idp-bot[bot]' ||
    (login === 'mx-io-idp-bot' && user?.type === 'Bot');
  const eligible = isDependabot || isStandardsBot;
  const workloadChanged = files.some(file =>
    isWorkloadConfiguration(file.filename) ||
    (file.previous_filename && isWorkloadConfiguration(file.previous_filename)));
  const allowed = eligible && !workloadChanged;

  return {
    is_dependabot: String(isDependabot),
    is_eligible_author: String(eligible),
    auto_merge_allowed: String(allowed),
    policy_reason: workloadChanged
      ? 'Auto-merge is not allowed for pull requests changing workload configuration.'
      : allowed
        ? 'Auto-merge is allowed for this approved bot author.'
        : 'Auto-merge is not allowed for this pull request author.',
    policy_code: workloadChanged ? 'workload_configuration' : allowed ? 'eligible_author' : 'ineligible_author',
    update_type: 'unknown',
    dependency_names: 'unknown',
    major_label_applied: 'false'
  };
}

async function evaluatePullRequest(github, repository, eventPullRequest) {
  const expectedHead = eventPullRequest?.head?.sha;
  const number = eventPullRequest?.number;
  if (!Number.isSafeInteger(number) || number < 1 || !/^[0-9a-f]{40}$/.test(expectedHead || '')) {
    throw new Error('A pull request number and exact event head SHA are required.');
  }
  const params = { ...repository, pull_number: number };
  const getPull = async () => (await github.rest.pulls.get(params)).data;
  const before = await getPull();
  if (before.state !== 'open' || before.head?.sha !== expectedHead ||
      !/^[0-9a-f]{40}$/.test(before.base?.sha || '') ||
      !Number.isSafeInteger(before.changed_files) || before.changed_files < 1 ||
      before.changed_files > 3000) {
    throw new Error('Pull request identity or changed-file count cannot be verified.');
  }

  const files = [];
  for (let page = 1; page <= Math.ceil(before.changed_files / 100); page++) {
    const batch = (await github.rest.pulls.listFiles({ ...params, per_page: 100, page })).data;
    if (!Array.isArray(batch) || batch.length === 0 || batch.length > 100) {
      throw new Error('Pull request changed-file list is incomplete.');
    }
    files.push(...batch);
  }
  if (files.length !== before.changed_files ||
      files.some(file => !file || typeof file.filename !== 'string' || !file.filename ||
        (file.status === 'renamed' && (typeof file.previous_filename !== 'string' || !file.previous_filename)) ||
        (file.previous_filename != null && typeof file.previous_filename !== 'string')) ||
      new Set(files.map(file => file.filename)).size !== files.length) {
    throw new Error('Pull request changed-file list cannot be verified.');
  }
  const after = await getPull();
  if (after.state !== 'open' || after.head?.sha !== expectedHead ||
      after.base?.sha !== before.base.sha || after.changed_files !== before.changed_files ||
      after.user?.login !== before.user?.login || after.user?.type !== before.user?.type) {
    throw new Error('Pull request changed while evaluating auto-merge policy.');
  }
  return evaluateAuthor(after.user, files);
}

module.exports = { evaluateAuthor, evaluatePullRequest };
