# PR validation verification

`verify-pr-validation` lets a pull request workflow prove, from GitHub Actions
run and job metadata only, that the **latest** `PR Verify` source attempt for
the pull request head succeeded in one named validation job, and that it
validated the **exact merge commit** the caller is about to plan, apply or deploy.
It reads metadata and nothing else: no checkout, no artifact download or upload,
no cloud access, no new authentication and no repository code from the pull
request is executed. A pass is evidence of validation, never authorization to
merge, deploy or write.

The caller job needs only `permissions: actions: read`. Setting `permissions` on
the job removes every other token permission.

## Caller contract

The caller may be any workflow, including `pr-verify.yml` itself or a separate
control workflow. The action does not inspect, depend on or trust the caller's
file; it takes everything from its inputs.

```yaml
verify-validation:
  if: github.event.pull_request.draft == false
  runs-on: ubuntu-latest
  permissions:
    actions: read
  steps:
    - id: validation
      uses: frasermolyneux/actions/verify-pr-validation@<FULL_RELEASE_SHA> # verify-pr-validation/vX.Y.Z
      with:
        required-job: build-and-test
        pull-request-number: ${{ github.event.pull_request.number }}
        head-sha: ${{ github.event.pull_request.head.sha }}
        merge-sha: ${{ github.sha }}
        github-token: ${{ github.token }}
```

Jobs that write (plan against production, apply, deploy) then declare
`needs: verify-validation`. A label-requested production plan also binds to the
same control attempt, as described in
[Control attempts and queued jobs](#control-attempts-and-queued-jobs).
Replace `<FULL_RELEASE_SHA>` with the full commit SHA of
the exact `verify-pr-validation/vX.Y.Z` release tag, verified as described in
[Verifying a pin](action-versioning.md#verifying-a-pin); never pin a rolling
alias or predict a patch suffix.

| Input | Requirement |
|---|---|
| `required-job` | Required; exactly `build-and-test` or `bicep-validation` |
| `pull-request-number` | Required; trusted event payload, never PR text |
| `head-sha` | Required; full lowercase pull request head SHA |
| `merge-sha` | Required; the tested `pull_request` merge commit, normally `github.sha`; never the head SHA |
| `github-token` | Required; the job token with `actions: read`, never a write or cloud credential |
| `wait-timeout-seconds` | Optional; `0` to `3600`, default `900`; polling is every 15 seconds |

Outputs, all validated before they are written: `run-id`, `run-attempt`,
`job-id`, `workflow-id`, `workflow-path` (always `.github/workflows/pr-verify.yml`),
`head-sha` and `merge-sha`. Treat the pass as bound to those values; a later
head or merge needs a new verification. Inputs are passed through the
environment, never interpolated into shell code.

### Control attempts and queued jobs

A bare `needs: verify-validation` does not cover a later attempt of the control run.
When failed or specific jobs are re-run, GitHub re-runs their dependants, but jobs
that are not included
[keep their outputs from the previous attempt](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs).
Re-running only a failed label-requested plan would therefore reuse an earlier
attempt's verification. The production-plan caller pattern binds the plan to
verification in the same control attempt:

```yaml
verify-validation:
  # ...as above, plus:
  outputs:
    verified-attempt: ${{ steps.receipt.outputs.attempt }}
  steps:
    - id: validation
      uses: frasermolyneux/actions/verify-pr-validation@<FULL_RELEASE_SHA> # verify-pr-validation/vX.Y.Z
      # with: ...as above
    - id: receipt
      shell: bash
      run: echo "attempt=$GITHUB_RUN_ATTEMPT" >> "$GITHUB_OUTPUT"

run-control:
  needs: verify-validation
  uses: ./.github/workflows/pr-verify.yml
  with:
    verified-attempt: ${{ needs.verify-validation.outputs.verified-attempt }}
```

- The receipt step runs only after the action passes, so the receipt exists only
  for a control attempt that verified successfully. The called workflow declares a
  `workflow_call` string input `verified-attempt`.
- The label-requested plan rejects a missing or older receipt as its first step,
  before any credential or Terraform step:

  ```yaml
  - name: Reject a label retry without current verification
    if: github.event.action == 'labeled' && inputs.verified-attempt != github.run_attempt
    shell: bash
    run: |
      echo "::error::Re-run all control jobs to verify source validation again before planning."
      exit 1
  ```

- To retry a label-requested plan, re-run **all** jobs of the control run, not only
  the failed ones, so the verifier runs again in that attempt.
- The receipt is the control run's own `github.run_attempt`. The action's
  `run-attempt` output is the attempt of the `PR Verify` **source** run that supplied
  the evidence. They belong to different runs and are never compared.
- The production plan job queues in its concurrency group and can start long after
  verification. When it enters its slot, it rereads the pull request, using the
  pull request access that job already has. It fails unless the pull request is still
  open and non-draft, still carries the plan label, and its `head.sha` and
  `merge_commit_sha` still equal the event head SHA and `github.sha`. If the label is
  absent at that point, the plan is blocked. Removing and re-adding the label for
  the same merge is not tracked separately.
- The latest source attempt is checked when the verifier runs. That check does not
  hold atomically through a later queue wait.
- The verifier job keeps `actions: read` only. Do not add pull request or other
  access to it for these checks.

## Producer contract

The producer must be the workflow named `PR Verify` at exactly
`.github/workflows/pr-verify.yml`, active, running on `pull_request` for
same-repository pull requests only. It must set a source-only run name and
quote it, because an unquoted `#` starts a YAML comment:

```yaml
name: PR Verify
run-name: "PR Verify #${{ github.event.pull_request.number }} ${{ github.event.action }} ${{ github.sha }}"
```

The run name contains only the pull request number, the event activity and
`github.sha`, which for `pull_request` is the merge commit GitHub actually tested.
`pull_requests` on a run is not used: it is empty for runs of open same-repository
pull requests in this estate.

GitHub's run metadata shows when `run-name` was applied. With `run-name`, the run's
`name` and `display_title` are both the run name (the run list and the attempt
endpoint agree, as recorded from a real run), while the workflow itself still
resolves as `PR Verify`. Without it, `name` is the workflow name and `display_title`
is the pull request title, which is untrusted text. The canonical workflow name is
enforced on the workflow at preflight; each run must then match the workflow ID and
path, have `name` equal to `display_title`, and have a `display_title` in the strict
run-name format. A run whose `name` differs from its `display_title` is ignored as
`run-name not applied` and its title is never parsed, so a pull request title shaped
like a run name cannot supply an activity or merge SHA. A producer that forgets
`run-name` therefore fails closed with that reason instead of being trusted.

### Trust model

The verifier proves what GitHub recorded for the run; it does not authenticate the
workflow definition that produced it. A `pull_request` run executes the workflow
file from the tested merge commit, so a pull request that edits `pr-verify.yml`
controls its own job names, steps and run name. Treat the producer file as
protected: require review of `.github/workflows/**` changes (for example with
`CODEOWNERS` and required review in branch protection or rulesets) and do not let a
pull request that changes the producer be its own independent evidence for write
jobs. This action adds no new authentication and does not change that boundary.

- **Source runs** are the activities `opened`, `synchronize`, `reopened` and
  `ready_for_review`. `labeled`, `unlabeled` and any other activity are control
  runs: they may keep running the existing label-driven plan, apply and deploy
  jobs (for example `run-prd-plan` and `deploy-dev`), but can never satisfy or
  replace source validation, even when they are the newest or an active same-head run.
- The required job keeps its exact name `build-and-test` or `bicep-validation`,
  with no matrix suffix, no reusable-workflow prefix, and a draft guard such as
  `if: github.event.pull_request.draft == false`. A draft or reduced suite must use a
  **distinct, non-qualifying** job name (for example `build-and-test (draft)`).
- A job can use an expression-valued `name` so that only qualifying runs carry the
  exact required name. GitHub can report a skipped job under its unevaluated
  expression instead of the expected name, so a missing or skipped required job is
  indistinguishable from an absent one and always fails closed.

## Selection and failure rules

1. Resolve the workflow at `.github/workflows/pr-verify.yml` and require the name
   `PR Verify` and state `active`.
2. List its `pull_request` runs for exactly the head SHA (paginated, bounded) and
   keep only runs whose workflow identity and path, applied run name (`name` equal to
   `display_title`), repository, head repository (no forks), head SHA, strict
   run-name format, pull request number and source activity
   all match. Everything else is ignored and counted in the failure message.
3. The latest source run by run number decides. Its merge SHA must equal
   `merge-sha`. There is **no** search for another passing run, no fallback to an
   older run or attempt, and no fallback after newer evidence is invalid: a newer
   failed, cancelled, in-flight or differently merged source run fails or waits
   instead of an older green one being used.
4. Only that run's **latest attempt** is read, from its attempt-specific job list
   (paginated, bounded, total checked). Every job must belong to that run, attempt
   and head. Exactly one job must carry the exact required name and be completed
   with conclusion `success`. Unrelated jobs, such as plans, are ignored whether
   they passed, failed or were skipped.
5. A completed non-success conclusion (`failure`, `cancelled`, `skipped`,
   `timed_out`, `neutral`, `action_required`, `stale`) fails immediately. A missing
   job in a completed attempt fails immediately.
6. A missing source run, a source job that has not appeared, or an in-flight job waits
   until `wait-timeout-seconds`, then fails closed with the last reason.
7. After a pass the run list is read again; if a newer source run or attempt
   appeared, the result is discarded and the newer evidence is verified instead.

Draft status is not read from the API, because `actions: read` cannot read pull
requests. It is enforced by the draft guard on the source job: a source job that was
skipped for a draft never satisfies the contract.

Transient `5xx` responses, network errors and response-body read failures are
retried up to three times;
`401`/`403` fail with the `actions: read` permission hint. Do not rerun a workflow
blindly: read the failure reason, then fix the producer, rerun the source
`PR Verify` run (a new attempt becomes the latest), or let the wait finish.

## Workflow design guidance

- Give control runs (label events) a concurrency group distinct from source runs,
  so a label event cannot cancel the source run that is still validating the head.
- Never let workflow-level `cancel-in-progress` cancel a job that writes (apply,
  import, destroy, deploy); keep write jobs in their own non-cancelling groups.
- Do not add shadow checks or custom bridging workflows that re-report the result;
  the required job in the source run is the one check.
- Avoid shared gate suites that mix source validation and control jobs in a way that
  lets a green rollup stand in for an expected required gate; check that every
  expected gate actually ran under its exact name.

## Validation

```powershell
node --test verify-pr-validation/verify.test.mjs
git diff --check
```

The contract suite runs on Windows and Linux without network access. It serves
GitHub-shaped run, attempt and job pages from an in-memory server through the real
client, and covers selection, reruns, labeled same-head runs, pagination bounds,
races, job-name and expression-name cases, API failures and input validation.
