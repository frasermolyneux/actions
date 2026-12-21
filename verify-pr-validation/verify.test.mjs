import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { GitHub, POLL_MS, VerificationError, WORKFLOW_PATH, judgeJobs, main, parseConfig, parseRunName, verify } from "./verify.mjs";

const REPO = "frasermolyneux/actions";
const REPO_ID = 4242;
const WORKFLOW = 777;
const PR = 12;
const HEAD = "a".repeat(40);
const MERGE = "b".repeat(40);
const OTHER_MERGE = "c".repeat(40);
const TOKEN = "token-value";
const SCRIPT = fileURLToPath(new URL("./verify.mjs", import.meta.url));

function run(overrides = {}) {
  const value = { id: 1000, number: 10, attempt: 1, action: "synchronize", merge: MERGE, head: HEAD,
    status: "completed", event: "pull_request", path: WORKFLOW_PATH, workflowId: WORKFLOW,
    repoId: REPO_ID, headRepoId: REPO_ID, ...overrides };
  const title = value.title ?? `PR Verify #${PR} ${value.action} ${value.merge}`;
  return {
    id: value.id, run_number: value.number, run_attempt: value.attempt, status: value.status, conclusion: "success",
    event: value.event, path: value.path, name: value.name ?? title, workflow_id: value.workflowId, head_sha: value.head,
    display_title: title,
    repository: { id: value.repoId },
    head_repository: value.headRepoId === null ? null : { id: value.headRepoId },
    pull_requests: [],
  };
}

function job(runId, attempt, overrides = {}) {
  return { id: runId * 10 + (overrides.index ?? 1), run_id: runId, run_attempt: attempt, head_sha: HEAD,
    name: "build-and-test", status: "completed", conclusion: "success", workflow_name: "PR Verify", ...overrides };
}

function defaultJobs(runId, attempt) {
  return [
    job(runId, attempt),
    job(runId, attempt, { index: 2, name: "terraform-plan-prd", conclusion: "failure" }),
    job(runId, attempt, { index: 3, name: "terraform-plan-dev", conclusion: "skipped" }),
  ];
}

function server(options = {}) {
  const state = {
    workflow: { id: WORKFLOW, name: "PR Verify", path: WORKFLOW_PATH, state: "active" },
    runs: [run()], jobs: {}, attempts: {}, pageSize: 100, calls: [], faults: [], runListings: 0,
    onRuns: undefined, ...options,
  };
  const page = (items, url) => {
    const number = Number(url.searchParams.get("page"));
    return items.slice((number - 1) * state.pageSize, number * state.pageSize);
  };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  state.request = async (href, init) => {
    const url = new URL(href);
    state.calls.push(`${url.pathname}${url.search}`);
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`);
    const fault = state.faults.shift();
    if (fault?.throw) throw fault.throw;
    if (fault?.bodyError) {
      return new Response(new ReadableStream({ pull(controller) { controller.error(fault.bodyError); } }), { status: 200 });
    }
    if (fault) return new Response(fault.body ?? "{}", { status: fault.status });
    const route = url.pathname.slice(`/repos/${REPO}`.length);
    let match;
    if (route === "/actions/workflows/pr-verify.yml") return state.workflow ? json(state.workflow) : json({}, 404);
    if ((match = /^\/actions\/workflows\/(\d+)\/runs$/.exec(route))) {
      assert.equal(Number(match[1]), WORKFLOW);
      assert.equal(url.searchParams.get("event"), "pull_request");
      assert.equal(url.searchParams.get("head_sha"), HEAD);
      assert.equal(url.searchParams.get("exclude_pull_requests"), "true");
      assert.equal(url.searchParams.get("per_page"), "100");
      state.runListings += 1;
      state.onRuns?.(state.runListings, state);
      return json({ total_count: state.runs.length, workflow_runs: page(state.runs, url) });
    }
    if ((match = /^\/actions\/runs\/(\d+)\/attempts\/(\d+)$/.exec(route))) {
      const key = `${match[1]}/${match[2]}`;
      const found = state.attempts[key] ?? state.runs.find(item => item.id === Number(match[1]) &&
        item.run_attempt === Number(match[2]));
      return found ? json(found) : json({}, 404);
    }
    if ((match = /^\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/.exec(route))) {
      const key = `${match[1]}/${match[2]}`;
      const jobs = state.jobs[key] ?? defaultJobs(Number(match[1]), Number(match[2]));
      return json({ total_count: state.totalOverride ?? jobs.length, jobs: page(jobs, url) });
    }
    return json({}, 404);
  };
  return state;
}

function harness(state, overrides = {}, onSleep) {
  const clock = { time: 0, sleeps: [] };
  const logs = [];
  const sleep = async ms => {
    clock.sleeps.push(ms);
    clock.time += ms;
    onSleep?.(clock.sleeps.length, state);
  };
  const api = new GitHub(TOKEN, REPO, { request: state.request, sleep });
  const config = { repository: REPO, repositoryId: REPO_ID, requiredJob: "build-and-test", number: PR,
    head: HEAD, merge: MERGE, token: TOKEN, waitSeconds: 0, ...overrides };
  return { clock, logs, verify: () => verify({ api, config, sleep, now: () => clock.time, log: message => logs.push(message) }) };
}

async function rejects(promise, pattern) {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof VerificationError, `expected VerificationError, saw ${error}`);
    assert.match(error.message, pattern);
    assert.doesNotMatch(error.message, new RegExp(TOKEN));
    return true;
  });
}

test("a successful latest source job passes and unrelated plan failures do not matter", async () => {
  const state = server();
  const result = await harness(state).verify();
  assert.deepEqual(result, { runId: 1000, runAttempt: 1, jobId: 10001, workflowId: WORKFLOW, workflowPath: WORKFLOW_PATH,
    headSha: HEAD, mergeSha: MERGE });
  assert.ok(state.calls.some(call => call.startsWith("/repos/frasermolyneux/actions/actions/runs/1000/attempts/1/jobs?")));
  assert.ok(state.calls.every(call => !/\/actions\/runs\/\d+$/.test(call.split("?")[0])),
    "the caller's own run is never consulted, so the caller workflow file does not matter");
});

test("bicep-validation is accepted as the other required job", async () => {
  const state = server({ jobs: { "1000/1": [job(1000, 1, { name: "bicep-validation" })] } });
  assert.equal((await harness(state, { requiredJob: "bicep-validation" }).verify()).jobId, 10001);
  await rejects(harness(state).verify(), /required job build-and-test is missing/);
});

test("only the real run-name representation, where name equals display_title, qualifies", async () => {
  assert.equal((await harness(server()).verify()).runId, 1000);
  const state = server({ runs: [
    run({ id: 1, number: 1, name: "" }),
    run({ id: 2, number: 2, name: "PR Controls" }),
    run({ id: 3, number: 3, name: `PR Verify #${PR} opened ${OTHER_MERGE}` }),
  ] });
  await rejects(harness(state).verify(), /Ignored runs: 3 run-name not applied/);
});

test("a pull request title shaped like a run-name is never accepted when the producer omits run-name", async () => {
  const spoofed = run({ name: "PR Verify" });
  await rejects(harness(server({ runs: [spoofed] })).verify(), /no source PR Verify run .* Ignored runs: 1 run-name not applied/);
  const older = run({ id: 900, number: 9, merge: OTHER_MERGE });
  const legitimate = server({ runs: [older, run({ name: "PR Verify" })] });
  await rejects(harness(legitimate).verify(), /the latest source run 900 .* validated merge/);
});

test("recorded real run, attempt and job payloads verify and skipped expression-named jobs do not count", async () => {
  const real = { repository: "frasermolyneux/actions", repositoryId: 581175524, workflowId: 463057760, runId: 50904777855,
    number: 101, head: "2fd47b20775f52a77503d0648e3140be857e6a17", merge: "1018d92f7d3c8d618b8f3b6ff769d0723f541996" };
  const title = `PR Verify #${real.number} opened ${real.merge}`;
  const recordedRun = { id: real.runId, name: title, display_title: title, path: WORKFLOW_PATH, event: "pull_request",
    status: "completed", conclusion: "failure", run_number: 1, run_attempt: 1, workflow_id: real.workflowId,
    head_sha: real.head, repository: { id: real.repositoryId }, head_repository: { id: real.repositoryId }, pull_requests: [] };
  const recordedJobs = [
    { id: 157134041341, name: "plan-like-failure", status: "completed", conclusion: "failure" },
    { id: 157134042041, name: "build-and-test", status: "completed", conclusion: "success" },
    { id: 157134043660, name: "${{ 'build-and-test' }}-expression", status: "completed", conclusion: "skipped" },
  ].map(item => ({ ...item, run_id: real.runId, run_attempt: 1, head_sha: real.head, workflow_name: title }));
  const recorded = jobs => async href => {
    const url = new URL(href);
    const prefix = `/repos/${real.repository}/actions`;
    const body = {
      [`${prefix}/workflows/pr-verify.yml`]: { id: real.workflowId, name: "PR Verify", path: WORKFLOW_PATH, state: "active" },
      [`${prefix}/workflows/${real.workflowId}/runs`]: { total_count: 1, workflow_runs: [recordedRun] },
      [`${prefix}/runs/${real.runId}/attempts/1`]: recordedRun,
      [`${prefix}/runs/${real.runId}/attempts/1/jobs`]: { total_count: jobs.length, jobs },
    }[url.pathname];
    if (url.pathname.endsWith("/runs")) {
      assert.equal(url.search, `?event=pull_request&head_sha=${real.head}&exclude_pull_requests=true&per_page=100&page=1`);
    }
    return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 });
  };
  const config = { repository: real.repository, repositoryId: real.repositoryId, requiredJob: "build-and-test",
    number: real.number, head: real.head, merge: real.merge, token: TOKEN, waitSeconds: 0 };
  const attempt = jobs => verify({ api: new GitHub(TOKEN, real.repository, { request: recorded(jobs) }), config });
  assert.deepEqual(await attempt(recordedJobs), { runId: real.runId, runAttempt: 1, jobId: 157134042041,
    workflowId: real.workflowId, workflowPath: WORKFLOW_PATH, headSha: real.head, mergeSha: real.merge });
  await rejects(attempt(recordedJobs.filter(item => item.name !== "build-and-test")),
    /required job build-and-test is missing from the completed attempt/);
  await rejects(verify({ api: new GitHub(TOKEN, real.repository, { request: recorded(recordedJobs) }),
    config: { ...config, merge: "d".repeat(40) } }), /validated merge 1018d92f7d3c8d618b8f3b6ff769d0723f541996/);
});

test("only the latest attempt counts, with no fallback to an older attempt receipt", async () => {
  const rerun = run({ id: 2000, number: 20, attempt: 2 });
  const state = server({ runs: [rerun], jobs: {
    "2000/1": [job(2000, 1, { conclusion: "cancelled" })],
    "2000/2": [job(2000, 2), job(2000, 2, { index: 2, name: "Test results summary" })],
  } });
  assert.equal((await harness(state).verify()).runAttempt, 2);
  assert.ok(state.calls.every(call => !call.includes("/attempts/1")));

  const failedRerun = server({ runs: [run({ id: 2000, number: 20, attempt: 2 })], jobs: {
    "2000/1": [job(2000, 1)],
    "2000/2": [job(2000, 2, { conclusion: "failure" })],
  } });
  await rejects(harness(failedRerun).verify(), /attempt 2: required job build-and-test concluded failure/);
});

test("the latest relevant source decides, never an older passing match", async () => {
  const failedLatest = server({ runs: [run({ id: 1, number: 1 }), run({ id: 2, number: 2 })],
    jobs: { "2/1": [job(2, 1, { conclusion: "failure" })] } });
  await rejects(harness(failedLatest).verify(), /source run 2 attempt 1: required job build-and-test concluded failure/);

  const cancelledLatest = server({ runs: [run({ id: 1, number: 1 }), run({ id: 2, number: 2, action: "reopened" })],
    jobs: { "2/1": [job(2, 1, { conclusion: "cancelled" })] } });
  await rejects(harness(cancelledLatest).verify(), /concluded cancelled/);

  const recovered = server({ runs: [run({ id: 1, number: 1 }), run({ id: 2, number: 2 })],
    jobs: { "1/1": [job(1, 1, { conclusion: "failure" })] } });
  assert.equal((await harness(recovered).verify()).runId, 2);
});

test("the latest source must have validated the exact merge, with no fallback to an older receipt", async () => {
  const state = server({ runs: [run({ id: 1, number: 1 }), run({ id: 2, number: 2, merge: OTHER_MERGE })] });
  await rejects(harness(state).verify(), new RegExp(`validated merge ${OTHER_MERGE}, not ${MERGE}`));

  const onlyStale = server({ runs: [run({ merge: OTHER_MERGE })] });
  await rejects(harness(onlyStale, { waitSeconds: 60 }).verify(), /validated merge/);
  assert.equal(onlyStale.calls.filter(call => call.includes("/jobs")).length, 0);
});

test("labeled and other control runs, including active same-head labeled runs, are ignored", async () => {
  const state = server({
    runs: [
      run({ id: 9, number: 9, action: "labeled", status: "in_progress" }),
      run({ id: 8, number: 8, action: "labeled" }),
      run({ id: 7, number: 7, action: "unlabeled", merge: OTHER_MERGE }),
      run({ id: 6, number: 6, action: "edited" }),
      run({ id: 1, number: 1, action: "opened" }),
    ],
    jobs: { "9/1": [job(9, 1, { status: "in_progress", conclusion: null })],
      "8/1": [job(8, 1, { conclusion: "failure" })] },
  });
  const result = await harness(state).verify();
  assert.equal(result.runId, 1);
  assert.ok(state.calls.every(call => !/runs\/[6-9]\//.test(call)), "control runs' jobs are never consulted");
});

test("a labeled run with a green build-and-test job cannot satisfy validation", async () => {
  const state = server({ runs: [run({ id: 9, number: 9, action: "labeled" })] });
  await rejects(harness(state).verify(), /no source PR Verify run.*Ignored runs: 1 control run/);
});

test("source actions opened, synchronize, reopened and ready_for_review all qualify", async () => {
  for (const action of ["opened", "synchronize", "reopened", "ready_for_review"]) {
    assert.equal((await harness(server({ runs: [run({ action })] })).verify()).runId, 1000, action);
  }
});

test("runs from other workflows, events, repositories, pull requests and heads are ignored", async () => {
  const state = server({ runs: [
    run({ id: 1, number: 1, path: ".github/workflows/pr-controls.yml" }),
    run({ id: 2, number: 2, name: "PR Controls" }),
    run({ id: 3, number: 3, workflowId: 999 }),
    run({ id: 4, number: 4, event: "push" }),
    run({ id: 5, number: 5, headRepoId: 1 }),
    run({ id: 6, number: 6, headRepoId: null }),
    run({ id: 7, number: 7, repoId: 1 }),
    run({ id: 8, number: 8, title: `PR Verify #13 opened ${MERGE}` }),
    run({ id: 9, number: 9, head: "d".repeat(40) }),
    run({ id: 10, number: 10, name: "PR Verify", title: "Fix the thing (the default pull request title)" }),
    run({ id: 11, number: 11, title: "A run-name that is not the contract" }),
  ] });
  await rejects(harness(state).verify(),
    /Ignored runs: 2 other workflow, 2 run-name not applied, 1 other event, 3 foreign repository, .*1 other pull request.*1 unrecognized run-name/);
  assert.ok(state.calls.every(call => !call.includes("/jobs")));
});

test("a missing source run waits boundedly and then fails closed", async () => {
  const state = server({ runs: [] });
  const waiting = harness(state, { waitSeconds: 40 });
  await rejects(waiting.verify(), /after waiting 40s: no source PR Verify run for head a+ has appeared/);
  assert.deepEqual(waiting.clock.sleeps, [POLL_MS, POLL_MS, 10_000]);

  const immediate = harness(server({ runs: [] }));
  await rejects(immediate.verify(), /not verified: no source/);
  assert.deepEqual(immediate.clock.sleeps, []);
});

test("a source run that appears during the wait is verified", async () => {
  const state = server({ runs: [] });
  const waiting = harness(state, { waitSeconds: 60 }, () => { state.runs.push(run()); });
  assert.equal((await waiting.verify()).runId, 1000);
  assert.match(waiting.logs[0], /Waiting for validation: no source/);
});

test("an in-flight required job waits and then passes, or times out without a pass", async () => {
  const state = server({ runs: [run({ status: "in_progress" })],
    jobs: { "1000/1": [job(1000, 1, { status: "in_progress", conclusion: null })] } });
  const waiting = harness(state, { waitSeconds: 120 }, () => {
    state.runs[0].status = "completed";
    state.jobs["1000/1"] = [job(1000, 1)];
  });
  assert.equal((await waiting.verify()).jobId, 10001);
  assert.equal(waiting.clock.sleeps.length, 1);

  const stuck = server({ runs: [run({ status: "queued" })], jobs: { "1000/1": [job(1000, 1, { status: "queued", conclusion: null })] } });
  await rejects(harness(stuck, { waitSeconds: 30 }).verify(), /after waiting 30s: source run 1000 attempt 1: required job build-and-test is queued/);
  await rejects(harness(stuck).verify(), /not verified: source run 1000/);
});

test("a required job that has not appeared waits only while the attempt is incomplete", async () => {
  const incomplete = server({ runs: [run({ status: "in_progress" })], jobs: { "1000/1": [] } });
  await rejects(harness(incomplete, { waitSeconds: 15 }).verify(), /has not appeared in the attempt yet/);

  const completed = server({ jobs: { "1000/1": [] } });
  await rejects(harness(completed, { waitSeconds: 60 }).verify(), /missing from the completed attempt/);
});

test("skipped, renamed, expression-named, matrix and draft-suite jobs never satisfy the required name", async () => {
  const names = [
    "${{ github.event.action != 'labeled' && 'build-and-test' || 'build-and-test (skipped)' }}",
    "build-and-test (net10.0)", "build-and-test (draft)", "Build and Test", "test-suites / build-and-test",
    "build-and-test ", "BUILD-AND-TEST",
  ];
  for (const name of names) {
    const state = server({ jobs: { "1000/1": [job(1000, 1, { name })] } });
    await rejects(harness(state, { waitSeconds: 30 }).verify(), /missing from the completed attempt.*unevaluated name expression/);
    assert.equal(state.calls.length > 0, true);
  }
  const skipped = server({ jobs: { "1000/1": [job(1000, 1, { conclusion: "skipped" })] } });
  await rejects(harness(skipped).verify(), /concluded skipped \(the pull request was a draft/);
});

test("every non-success conclusion fails immediately even when a wait is allowed", async () => {
  for (const conclusion of ["failure", "cancelled", "skipped", "timed_out", "neutral", "action_required", "stale", null]) {
    const state = server({ jobs: { "1000/1": [job(1000, 1, { conclusion })] } });
    const attempt = harness(state, { waitSeconds: 300 });
    await rejects(attempt.verify(), /required job build-and-test concluded/);
    assert.deepEqual(attempt.clock.sleeps, [], String(conclusion));
  }
});

test("duplicate required jobs and job metadata from another run, attempt or head fail closed", async () => {
  const duplicate = server({ jobs: { "1000/1": [job(1000, 1), job(1000, 1, { index: 2 })] } });
  await rejects(harness(duplicate).verify(), /lists 2 jobs named build-and-test/);
  for (const overrides of [{ run_id: 5 }, { run_attempt: 2 }, { head_sha: "d".repeat(40) }]) {
    const state = server({ jobs: { "1000/1": [job(1000, 1, overrides)] } });
    await rejects(harness(state).verify(), /does not belong to run 1000 attempt 1/);
  }
});

test("jobs and runs are read across pages and the required job may be on any page", async () => {
  const jobs = [1, 2, 3, 4, 5].map(index => job(1000, 1, { index, name: index === 5 ? "build-and-test" : `other-${index}` }));
  const jobPages = server({ jobs: { "1000/1": jobs }, pageSize: 2 });
  assert.equal((await harness(jobPages).verify()).jobId, 10005);
  assert.equal(jobPages.calls.filter(call => call.includes("/jobs?")).length, 3);

  const runs = [1, 2, 3, 4, 5].map(number => run({ id: number, number, merge: number === 5 ? MERGE : OTHER_MERGE }));
  const runPages = server({ runs, pageSize: 2 });
  assert.equal((await harness(runPages).verify()).runId, 5);
});

test("inconsistent or unbounded pagination fails closed", async () => {
  const short = server({ jobs: { "1000/1": [job(1000, 1)] } });
  short.totalOverride = 5;
  await rejects(harness(short).verify(), /Jobs pagination is inconsistent \(1 of 5\)/);

  const manyJobs = Array.from({ length: 11 }, (_, index) => job(1000, 1, { index: index + 1, name: `job-${index}` }));
  await rejects(harness(server({ jobs: { "1000/1": manyJobs }, pageSize: 1 })).verify(), /Jobs exceed the 10-page bound/);

  const manyRuns = Array.from({ length: 11 }, (_, index) => run({ id: index + 1, number: index + 1 }));
  await rejects(harness(server({ runs: manyRuns, pageSize: 1 })).verify(), /Workflow runs exceed the 10-page bound/);

  await rejects(harness(server({ runs: [run({ id: 1, number: 1 }), run({ id: 1, number: 2 })] })).verify(), /listed twice/);
  await rejects(harness(server({ runs: [run({ id: 1, number: 1 }), run({ id: 2, number: 1 })] })).verify(),
    /ambiguous run number/);
});

test("a newer source attempt or run appearing during verification supersedes the earlier result", async () => {
  const newerAttempt = server();
  newerAttempt.onRuns = count => {
    if (count === 2 && newerAttempt.runs[0].run_attempt === 1) {
      newerAttempt.runs[0].run_attempt = 2;
      newerAttempt.runs[0].status = "in_progress";
      newerAttempt.jobs["1000/2"] = [job(1000, 2, { status: "in_progress", conclusion: null })];
    }
  };
  await rejects(harness(newerAttempt).verify(), /attempt 1 was superseded during verification/);

  const settled = server();
  settled.onRuns = count => {
    if (count === 2) {
      settled.runs[0].run_attempt = 2;
      settled.runs[0].status = "in_progress";
      settled.jobs["1000/2"] = [job(1000, 2, { status: "in_progress", conclusion: null })];
    }
  };
  const waiting = harness(settled, { waitSeconds: 60 }, () => {
    settled.runs[0].status = "completed";
    settled.jobs["1000/2"] = [job(1000, 2, { conclusion: "failure" })];
  });
  await rejects(waiting.verify(), /attempt 2: required job build-and-test concluded failure/);

  const newerRun = server();
  newerRun.onRuns = count => {
    if (count === 2) newerRun.runs.push(run({ id: 2000, number: 20, action: "reopened", status: "in_progress" }));
  };
  await rejects(harness(newerRun).verify(), /source run 1000 attempt 1 was superseded/);
});

test("attempt metadata that disagrees with the run listing fails closed", async () => {
  for (const mutate of [
    attempt => { attempt.head_sha = "d".repeat(40); },
    attempt => { attempt.display_title = `PR Verify #${PR} synchronize ${OTHER_MERGE}`; },
    attempt => { attempt.display_title = `PR Verify #${PR} reopened ${MERGE}`; },
    attempt => { attempt.run_number = 99; },
    attempt => { attempt.run_attempt = 2; },
    attempt => { attempt.path = ".github/workflows/other.yml"; },
  ]) {
    const attempt = run();
    mutate(attempt);
    const state = server({ attempts: { "1000/1": attempt } });
    await rejects(harness(state).verify(), /is inconsistent with its listing/);
  }
});

test("the producer must be the active PR Verify workflow at the exact path", async () => {
  await rejects(harness(server({ workflow: { id: WORKFLOW, name: "PR Verify", path: ".github/workflows/pr-controls.yml",
    state: "active" } })).verify(), /named "PR Verify" at \.github\/workflows\/pr-verify\.yml/);
  await rejects(harness(server({ workflow: { id: WORKFLOW, name: "Controls", path: WORKFLOW_PATH, state: "active" } })).verify(),
    /named "PR Verify"/);
  await rejects(harness(server({ workflow: { id: WORKFLOW, name: "PR Verify", path: WORKFLOW_PATH, state: "disabled_manually" } })).verify(),
    /is disabled_manually, not active/);
  await rejects(harness(server({ workflow: null })).verify(), /could not find .*pr-verify\.yml \(HTTP 404\)/);
});

test("API failures are actionable, bounded, retried only when transient and never leak the token", async () => {
  await rejects(harness(server({ faults: [{ status: 403 }] })).verify(), /HTTP 403\); the calling job needs "permissions: actions: read"/);
  await rejects(harness(server({ faults: [{ status: 401 }] })).verify(), /HTTP 401/);

  const transient = server({ faults: [{ status: 502 }, { throw: new TypeError("fetch failed") }] });
  const attempt = harness(transient);
  assert.equal((await attempt.verify()).runId, 1000);
  assert.deepEqual(attempt.clock.sleeps, [1000, 2000]);

  const persistent = server({ faults: [{ status: 500 }, { status: 500 }, { status: 500 }] });
  await rejects(harness(persistent).verify(), /HTTP 500/);
  assert.equal(persistent.calls.length, 3);

  const network = server({ faults: [{ throw: new TypeError("redirect") }, { throw: new TypeError("redirect") },
    { throw: new TypeError("redirect") }] });
  await rejects(harness(network).verify(), /GitHub request failed \(TypeError\)/);

  const reset = server({ faults: [{ bodyError: new TypeError("terminated") }, { bodyError: new TypeError("terminated") }] });
  const resetAttempt = harness(reset);
  assert.equal((await resetAttempt.verify()).runId, 1000);
  assert.deepEqual(resetAttempt.clock.sleeps, [1000, 2000]);
  const brokenBody = { bodyError: new TypeError("terminated") };
  const exhausted = server({ faults: [brokenBody, brokenBody, brokenBody] });
  await rejects(harness(exhausted).verify(), /response body could not be read \(TypeError\)/);
  assert.equal(exhausted.calls.length, 3);

  await rejects(harness(server({ faults: [{ status: 200, body: "not json" }] })).verify(), /invalid JSON/);
  await rejects(harness(server({ faults: [{ status: 200, body: "[]" }] })).verify(), /Producer workflow metadata is not an object/);
});

test("the GitHub client only builds validated routes", async () => {
  const state = server();
  const api = new GitHub(TOKEN, REPO, { request: state.request });
  await api.workflow();
  await api.runs(WORKFLOW, HEAD, 1);
  assert.deepEqual(state.calls, [
    "/repos/frasermolyneux/actions/actions/workflows/pr-verify.yml",
    `/repos/frasermolyneux/actions/actions/workflows/777/runs?event=pull_request&head_sha=${HEAD}&exclude_pull_requests=true&per_page=100&page=1`,
  ]);
  assert.throws(() => api.runs("777/../x", HEAD, 1), VerificationError);
  assert.throws(() => api.runs(WORKFLOW, "main", 1), VerificationError);
  assert.throws(() => api.attempt(1.5, 1), VerificationError);
  assert.throws(() => api.jobs(1, 0, 1), VerificationError);
  assert.throws(() => new GitHub("bad token", REPO), VerificationError);
  assert.throws(() => new GitHub(TOKEN, "not-a-repository"), VerificationError);
});

test("run-names are parsed strictly and untrusted text cannot be accepted as a run-name", () => {
  assert.deepEqual(parseRunName(`PR Verify #12 opened ${MERGE}`), { number: 12, action: "opened", mergeSha: MERGE });
  assert.deepEqual(parseRunName(`PR Verify #7 ready_for_review ${MERGE}`).action, "ready_for_review");
  for (const bad of [
    `PR Verify #12 opened ${MERGE}\n`, `PR Verify #12 opened ${MERGE} `, ` PR Verify #12 opened ${MERGE}`,
    `PR Verify #12 opened ${MERGE.toUpperCase()}`, `PR Verify #12 opened ${MERGE}0`, `PR Verify #12 opened ${"b".repeat(39)}`,
    `PR Verify #0 opened ${MERGE}`, `PR Verify #012 opened ${MERGE}`, `PR Verify #1234567890 opened ${MERGE}`,
    `PR Verify # opened ${MERGE}`, `PR Verify #12 ${MERGE}`, `PR Verify #12  opened ${MERGE}`,
    `PR Verify #12 opened extra ${MERGE}`, `PR Verify #12 Opened ${MERGE}`, `PR Verify #12 op-ened ${MERGE}`,
    `pr verify #12 opened ${MERGE}`, `PR Verify #12 opened ${MERGE}\nPR Verify #13 opened ${MERGE}`,
    "PR Verify ", "", null, undefined, 12, {},
  ]) assert.equal(parseRunName(bad), null, JSON.stringify(bad));
});

function environment(overrides = {}) {
  return { GITHUB_REPOSITORY: REPO, GITHUB_REPOSITORY_ID: String(REPO_ID), GH_TOKEN: TOKEN,
    VERIFY_REQUIRED_JOB: "build-and-test", VERIFY_PULL_REQUEST: String(PR), VERIFY_HEAD_SHA: HEAD,
    VERIFY_MERGE_SHA: MERGE, VERIFY_WAIT_TIMEOUT: "900", ...overrides };
}

test("inputs are validated before any request is made", () => {
  assert.deepEqual(parseConfig(environment()), { repository: REPO, repositoryId: REPO_ID, requiredJob: "build-and-test",
    number: PR, head: HEAD, merge: MERGE, token: TOKEN, waitSeconds: 900 });
  assert.equal(parseConfig(environment({ VERIFY_REQUIRED_JOB: "bicep-validation", VERIFY_WAIT_TIMEOUT: "0" })).waitSeconds, 0);
  assert.equal(parseConfig(environment({ VERIFY_WAIT_TIMEOUT: "3600" })).waitSeconds, 3600);
  const bad = [
    { VERIFY_REQUIRED_JOB: "terraform-plan-prd" }, { VERIFY_REQUIRED_JOB: "" }, { VERIFY_REQUIRED_JOB: "build-and-test\nx" },
    { VERIFY_PULL_REQUEST: "0" }, { VERIFY_PULL_REQUEST: "012" }, { VERIFY_PULL_REQUEST: "1e3" }, { VERIFY_PULL_REQUEST: "-1" },
    { VERIFY_PULL_REQUEST: "1234567890" }, { VERIFY_PULL_REQUEST: "" }, { VERIFY_PULL_REQUEST: "12 " },
    { VERIFY_HEAD_SHA: "a".repeat(39) }, { VERIFY_HEAD_SHA: "A".repeat(40) }, { VERIFY_HEAD_SHA: "main" }, { VERIFY_HEAD_SHA: "" },
    { VERIFY_MERGE_SHA: "" }, { VERIFY_MERGE_SHA: undefined }, { VERIFY_MERGE_SHA: "g".repeat(40) },
    { VERIFY_MERGE_SHA: HEAD },
    { VERIFY_WAIT_TIMEOUT: "-1" }, { VERIFY_WAIT_TIMEOUT: "3601" }, { VERIFY_WAIT_TIMEOUT: "1.5" }, { VERIFY_WAIT_TIMEOUT: "" },
    { VERIFY_WAIT_TIMEOUT: "09" }, { VERIFY_WAIT_TIMEOUT: "abc" },
    { GH_TOKEN: "" }, { GH_TOKEN: "has space" }, { GH_TOKEN: undefined },
    { GITHUB_REPOSITORY: "no-slash" }, { GITHUB_REPOSITORY: "a/b/c" }, { GITHUB_REPOSITORY: "a/b c" },
    { GITHUB_REPOSITORY_ID: "0" }, { GITHUB_REPOSITORY_ID: "x" }, { GITHUB_REPOSITORY_ID: undefined },
  ];
  for (const overrides of bad) {
    assert.throws(() => parseConfig(environment(overrides)), VerificationError, JSON.stringify(overrides));
  }
});

test("judgeJobs treats an exact successful job as the only pass", () => {
  const base = { requiredJob: "build-and-test", run: { id: 1, attempt: 1 }, attemptStatus: "completed", head: HEAD };
  assert.equal(judgeJobs({ ...base, jobs: [job(1, 1)] }).state, "pass");
  assert.equal(judgeJobs({ ...base, jobs: [job(1, 1, { conclusion: "success", name: "terraform-plan-prd" })] }).state, "fail");
  assert.equal(judgeJobs({ ...base, attemptStatus: "in_progress", jobs: [] }).state, "pending");
});

test("main publishes only validated identities and a metadata-only summary", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "verify-pr-validation-"));
  const output = path.join(directory, "output");
  const summary = path.join(directory, "summary");
  await writeFile(output, "");
  await writeFile(summary, "");
  const state = server();
  const api = new GitHub(TOKEN, REPO, { request: state.request });
  const result = await main({ ...environment(), GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary }, { api });
  assert.equal(result.runId, 1000);
  assert.equal(await readFile(output, "utf8"), [
    "run-id=1000", "run-attempt=1", "job-id=10001", `workflow-id=${WORKFLOW}`, `workflow-path=${WORKFLOW_PATH}`,
    `head-sha=${HEAD}`, `merge-sha=${MERGE}`, "",
  ].join("\n"));
  assert.match(await readFile(summary, "utf8"), /does not authorize a merge, deployment or any other write/);

  const failing = server({ jobs: { "1000/1": [job(1000, 1, { conclusion: "failure" })] } });
  const failedOutput = path.join(directory, "failed-output");
  await writeFile(failedOutput, "");
  await rejects(main({ ...environment(), GITHUB_OUTPUT: failedOutput },
    { api: new GitHub(TOKEN, REPO, { request: failing.request }) }), /concluded failure/);
  assert.equal(await readFile(failedOutput, "utf8"), "");
  await rejects(main(environment()), /GITHUB_OUTPUT is required/);
});

test("the command line exits non-zero with a workflow error and without echoing the token", () => {
  const secret = "ghs_secretTokenValue123";
  const result = spawnSync(process.execPath, [SCRIPT], {
    env: { ...environment({ GH_TOKEN: secret, VERIFY_REQUIRED_JOB: "terraform-plan-prd" }), GITHUB_OUTPUT: path.join(os.tmpdir(), "unused") },
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^::error::required-job must be one of: build-and-test, bicep-validation/);
  assert.doesNotMatch(result.stderr + result.stdout, new RegExp(secret));
});
