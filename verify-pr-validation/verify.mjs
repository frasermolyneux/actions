import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const CONTRACT = "verify-pr-validation-v1";
export const WORKFLOW_PATH = ".github/workflows/pr-verify.yml";
export const WORKFLOW_NAME = "PR Verify";
export const REQUIRED_JOBS = Object.freeze(["build-and-test", "bicep-validation"]);
// Only these activity types validate a head; labeled/unlabeled runs are control runs.
export const SOURCE_ACTIONS = Object.freeze(["opened", "synchronize", "reopened", "ready_for_review"]);
export const MAX_WAIT_SECONDS = 3600;
export const POLL_MS = 15_000;
const MAX_RUN_PAGES = 10;
const MAX_JOB_PAGES = 10;
const MAX_BYTES = 8 * 1024 * 1024;
const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/;
const RUN_NAME = /^PR Verify #([1-9][0-9]{0,8}) ([a-z_]{1,32}) ([0-9a-f]{40})$/;

export class VerificationError extends Error {
  constructor(message) {
    super(message);
    this.name = "VerificationError";
  }
}

function fail(message) {
  throw new VerificationError(message);
}

function object(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${label} metadata is not an object`);
  return value;
}

function positive(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) fail(`${label} must be a positive integer`);
  return value;
}

function digits(value, label, max = 15) {
  if (typeof value !== "string" || !new RegExp(`^[1-9][0-9]{0,${max - 1}}$`).test(value)) {
    fail(`${label} must be a positive decimal integer`);
  }
  return Number(value);
}

function sha(value, label) {
  if (typeof value !== "string" || !SHA.test(value)) fail(`${label} must be a full lowercase 40-character commit SHA`);
  return value;
}

export function parseRunName(title) {
  if (typeof title !== "string") return null;
  const match = RUN_NAME.exec(title);
  return match ? { number: Number(match[1]), action: match[2], mergeSha: match[3] } : null;
}

export function parseConfig(env) {
  if (!REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) fail("GITHUB_REPOSITORY is not a valid owner/name");
  if (!REQUIRED_JOBS.includes(env.VERIFY_REQUIRED_JOB)) {
    fail(`required-job must be one of: ${REQUIRED_JOBS.join(", ")}`);
  }
  const head = sha(env.VERIFY_HEAD_SHA, "head-sha");
  const merge = sha(env.VERIFY_MERGE_SHA, "merge-sha");
  if (merge === head) fail("merge-sha must be the tested pull_request merge commit (github.sha), not the pull request head");
  if (typeof env.VERIFY_WAIT_TIMEOUT !== "string" || !/^(?:0|[1-9][0-9]{0,3})$/.test(env.VERIFY_WAIT_TIMEOUT) ||
      Number(env.VERIFY_WAIT_TIMEOUT) > MAX_WAIT_SECONDS) {
    fail(`wait-timeout-seconds must be an integer from 0 to ${MAX_WAIT_SECONDS}`);
  }
  if (typeof env.GH_TOKEN !== "string" || !/^[\x21-\x7e]+$/.test(env.GH_TOKEN)) fail("github-token is required");
  return {
    repository: env.GITHUB_REPOSITORY,
    repositoryId: digits(env.GITHUB_REPOSITORY_ID, "GITHUB_REPOSITORY_ID"),
    requiredJob: env.VERIFY_REQUIRED_JOB,
    number: digits(env.VERIFY_PULL_REQUEST, "pull-request-number", 9),
    head, merge,
    token: env.GH_TOKEN,
    waitSeconds: Number(env.VERIFY_WAIT_TIMEOUT),
  };
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function describeStatus(status, pathname) {
  if (status === 401 || status === 403) {
    return `GitHub rejected the request (HTTP ${status}); the calling job needs "permissions: actions: read" and the job token`;
  }
  if (status === 404) return `GitHub could not find ${pathname} (HTTP 404)`;
  return `GitHub request failed (HTTP ${status})`;
}

export class GitHub {
  constructor(token, repository, { request = fetch, sleep = delay } = {}) {
    if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)) fail("A job token is required");
    const parts = REPOSITORY.exec(repository ?? "");
    if (!parts) fail("Invalid repository");
    this.token = token;
    this.base = `/repos/${parts[1]}/${parts[2]}`;
    this.request = request;
    this.sleep = sleep;
  }

  async get(pathname, params = {}) {
    const url = new URL(`https://api.github.com${this.base}${pathname}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
    for (let attempt = 1; ; attempt++) {
      let response;
      try {
        response = await this.request(url.href, {
          method: "GET",
          headers: { Authorization: `Bearer ${this.token}`, Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28" },
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        });
      } catch (error) {
        if (attempt < 3) {
          await this.sleep(1000 * attempt);
          continue;
        }
        fail(`GitHub request failed (${error?.name ?? "network error"})`);
      }
      if (response.status >= 500 && attempt < 3) {
        await this.sleep(1000 * attempt);
        continue;
      }
      if (!response.ok) fail(describeStatus(response.status, pathname));
      let text;
      try {
        text = await response.text();
      } catch (error) {
        if (attempt < 3) {
          await this.sleep(1000 * attempt);
          continue;
        }
        fail(`GitHub response body could not be read (${error?.name ?? "network error"})`);
      }
      if (Buffer.byteLength(text) > MAX_BYTES) fail("GitHub metadata exceeds the read bound");
      try {
        return JSON.parse(text);
      } catch {
        fail("GitHub returned invalid JSON");
      }
    }
  }

  workflow() {
    return this.get(`/actions/workflows/${WORKFLOW_PATH.split("/").pop()}`);
  }

  runs(workflowId, head, page) {
    return this.get(`/actions/workflows/${positive(workflowId, "Workflow id")}/runs`, {
      event: "pull_request", head_sha: sha(head, "Head SHA"), exclude_pull_requests: "true",
      per_page: 100, page: positive(page, "Page"),
    });
  }

  attempt(runId, attempt) {
    return this.get(`/actions/runs/${positive(runId, "Run id")}/attempts/${positive(attempt, "Attempt")}`);
  }

  jobs(runId, attempt, page) {
    return this.get(`/actions/runs/${positive(runId, "Run id")}/attempts/${positive(attempt, "Attempt")}/jobs`,
      { per_page: 100, page: positive(page, "Page") });
  }
}

async function collect(readPage, field, maxPages, label) {
  const rows = [];
  let total = 0;
  for (let page = 1; page <= maxPages; page++) {
    const body = object(await readPage(page), label);
    const items = body[field];
    if (!Array.isArray(items) || !Number.isSafeInteger(body.total_count) || body.total_count < 0) {
      fail(`${label} metadata has an invalid page`);
    }
    rows.push(...items);
    total = body.total_count;
    if (items.length === 0 || rows.length >= total) {
      if (rows.length !== total) fail(`${label} pagination is inconsistent (${rows.length} of ${total})`);
      return rows;
    }
  }
  return fail(`${label} exceed the ${maxPages}-page bound`);
}

function runFacts(run, label) {
  object(run, label);
  const text = value => (typeof value === "string" ? value : "");
  return {
    id: positive(run.id, `${label} id`),
    number: positive(run.run_number, `${label} number`),
    attempt: positive(run.run_attempt, `${label} attempt`),
    status: text(run.status),
    event: text(run.event),
    path: text(run.path),
    name: text(run.name),
    workflowId: positive(run.workflow_id, `${label} workflow`),
    headSha: text(run.head_sha),
    title: text(run.display_title),
    repositoryId: run.repository?.id,
    headRepositoryId: run.head_repository?.id,
  };
}

// Returns the ignore reason, or the parsed run-name when the run is a source candidate.
function classify(facts, context) {
  if (facts.event !== "pull_request") return { reason: "other event" };
  if (facts.path !== WORKFLOW_PATH || facts.workflowId !== context.workflowId) return { reason: "other workflow" };
  // GitHub reports a run-name as both name and display_title. Without run-name, name is the workflow
  // name and display_title is the pull request title, which is untrusted text and is never parsed.
  if (facts.name === "" || facts.name !== facts.title) return { reason: "run-name not applied" };
  if (facts.repositoryId !== context.repositoryId || facts.headRepositoryId !== context.repositoryId) {
    return { reason: "foreign repository" };
  }
  if (facts.headSha !== context.head) return { reason: "other head" };
  const name = parseRunName(facts.title);
  if (!name) return { reason: "unrecognized run-name" };
  if (name.number !== context.number) return { reason: "other pull request" };
  if (!SOURCE_ACTIONS.includes(name.action)) return { reason: "control run" };
  return { name };
}

async function sourceRuns(api, context) {
  const rows = await collect(page => api.runs(context.workflowId, context.head, page),
    "workflow_runs", MAX_RUN_PAGES, "Workflow runs");
  const ignored = {};
  const sources = [];
  const seen = new Set();
  for (const row of rows) {
    const facts = runFacts(row, "Workflow run");
    if (seen.has(facts.id)) fail(`Workflow run ${facts.id} was listed twice`);
    seen.add(facts.id);
    const verdict = classify(facts, context);
    if (verdict.reason) {
      ignored[verdict.reason] = (ignored[verdict.reason] ?? 0) + 1;
      continue;
    }
    sources.push({ ...facts, name: verdict.name });
  }
  sources.sort((a, b) => b.number - a.number);
  if (sources.length > 1 && sources[0].number === sources[1].number) fail("Source runs have an ambiguous run number");
  return { latest: sources[0], ignored, listed: rows.length };
}

export function judgeJobs({ jobs, requiredJob, run, attemptStatus, head }) {
  const rows = jobs.map(job => {
    object(job, "Job");
    if (job.run_id !== run.id || job.run_attempt !== run.attempt || job.head_sha !== head) {
      fail(`Job ${job.id} metadata does not belong to run ${run.id} attempt ${run.attempt} at the verified head`);
    }
    return { id: positive(job.id, "Job id"), name: String(job.name ?? ""), status: String(job.status ?? ""),
      conclusion: job.conclusion === null ? null : String(job.conclusion ?? "") };
  });
  const matches = rows.filter(job => job.name === requiredJob);
  if (matches.length > 1) return { state: "fail", reason: `the attempt lists ${matches.length} jobs named ${requiredJob}` };
  if (matches.length === 0) {
    return attemptStatus === "completed"
      ? { state: "fail", reason: `required job ${requiredJob} is missing from the completed attempt; a skipped, ` +
          "renamed, matrix, reduced-suite or reusable-workflow job does not count " +
          "(skipped jobs can appear under an unevaluated name expression)" }
      : { state: "pending", reason: `required job ${requiredJob} has not appeared in the attempt yet` };
  }
  const [job] = matches;
  if (job.status !== "completed") return { state: "pending", reason: `required job ${requiredJob} is ${job.status}` };
  if (job.conclusion === "success") return { state: "pass", job };
  return { state: "fail", reason: `required job ${requiredJob} concluded ${job.conclusion}` +
    (job.conclusion === "skipped" ? " (the pull request was a draft or the job condition did not run it)" : "") };
}

function ignoredSummary(ignored) {
  const entries = Object.entries(ignored);
  return entries.length === 0 ? "" : ` Ignored runs: ${entries.map(([reason, count]) => `${count} ${reason}`).join(", ")}.`;
}

async function preflight(api, config) {
  const workflow = object(await api.workflow(), "Producer workflow");
  if (workflow.path !== WORKFLOW_PATH || workflow.name !== WORKFLOW_NAME) {
    fail(`The producer must be the workflow named "${WORKFLOW_NAME}" at ${WORKFLOW_PATH}`);
  }
  if (workflow.state !== "active") fail(`The ${WORKFLOW_PATH} workflow is ${workflow.state}, not active`);
  return { repositoryId: config.repositoryId, workflowId: positive(workflow.id, "Producer workflow id"),
    number: config.number, head: config.head };
}

async function evaluate(api, config, context) {
  const snapshot = await sourceRuns(api, context);
  const { latest } = snapshot;
  if (!latest) {
    return { state: "pending", reason: `no source ${WORKFLOW_NAME} run for head ${config.head} has appeared ` +
      `(${snapshot.listed} listed).${ignoredSummary(snapshot.ignored)}` };
  }
  if (latest.name.mergeSha !== config.merge) {
    return { state: "fail", reason: `the latest source run ${latest.id} (${latest.name.action}) validated merge ` +
      `${latest.name.mergeSha}, not ${config.merge}; revalidate the pull request` };
  }
  const attemptRun = runFacts(await api.attempt(latest.id, latest.attempt), "Source attempt");
  const verdict = classify(attemptRun, context);
  if (verdict.reason || attemptRun.id !== latest.id || attemptRun.attempt !== latest.attempt ||
      attemptRun.number !== latest.number || verdict.name.mergeSha !== latest.name.mergeSha ||
      verdict.name.action !== latest.name.action) {
    fail(`Source run ${latest.id} attempt ${latest.attempt} is inconsistent with its listing`);
  }
  const jobs = await collect(page => api.jobs(latest.id, latest.attempt, page), "jobs", MAX_JOB_PAGES, "Jobs");
  const judged = judgeJobs({ jobs, requiredJob: config.requiredJob, run: latest,
    attemptStatus: attemptRun.status, head: config.head });
  const where = `source run ${latest.id} attempt ${latest.attempt}`;
  if (judged.state !== "pass") return { state: judged.state, reason: `${where}: ${judged.reason}` };
  const confirm = await sourceRuns(api, context);
  if (confirm.latest?.id !== latest.id || confirm.latest.attempt !== latest.attempt) {
    return { state: "pending", reason: `${where} was superseded during verification` };
  }
  return { state: "pass", result: { runId: latest.id, runAttempt: latest.attempt, jobId: judged.job.id,
    workflowId: context.workflowId, workflowPath: WORKFLOW_PATH, headSha: config.head, mergeSha: config.merge } };
}

export async function verify({ api, config, sleep = delay, now = Date.now, log = console.log }) {
  const context = await preflight(api, config);
  const deadline = now() + config.waitSeconds * 1000;
  for (;;) {
    const outcome = await evaluate(api, config, context);
    if (outcome.state === "pass") return outcome.result;
    if (outcome.state === "fail") fail(`Validation is not verified: ${outcome.reason}`);
    const remaining = deadline - now();
    if (remaining <= 0) {
      fail(`Validation is not verified${config.waitSeconds > 0 ? ` after waiting ${config.waitSeconds}s` : ""}: ${outcome.reason}`);
    }
    log(`Waiting for validation: ${outcome.reason}`);
    await sleep(Math.min(POLL_MS, remaining));
  }
}

export async function main(env = process.env, dependencies = {}) {
  if (!env.GITHUB_OUTPUT) fail("GITHUB_OUTPUT is required");
  const config = parseConfig(env);
  const api = dependencies.api ?? new GitHub(config.token, config.repository);
  const result = await verify({ api, config, ...dependencies.timing });
  await appendFile(env.GITHUB_OUTPUT, [
    `run-id=${result.runId}`, `run-attempt=${result.runAttempt}`, `job-id=${result.jobId}`,
    `workflow-id=${result.workflowId}`, `workflow-path=${result.workflowPath}`,
    `head-sha=${result.headSha}`, `merge-sha=${result.mergeSha}`, "",
  ].join("\n"));
  if (env.GITHUB_STEP_SUMMARY) {
    await appendFile(env.GITHUB_STEP_SUMMARY, [
      "### PR validation verified", "",
      `Job \`${config.requiredJob}\` succeeded in source run ${result.runId} (attempt ${result.runAttempt}) ` +
        `for pull request #${config.number}.`,
      `Head \`${result.headSha}\`, tested merge \`${result.mergeSha}\`.`,
      "This is metadata only; it does not authorize a merge, deployment or any other write.", "",
    ].join("\n"));
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    const known = error instanceof VerificationError;
    console.error(`::error::${known ? error.message : "verify-pr-validation failed unexpectedly"}`);
    if (!known) console.error(error?.name);
    process.exitCode = 1;
  }
}
