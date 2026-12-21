# .NET Test Environment and Reporting

These composites support repositories that run `dotnet test` suites (optionally alongside an npm-based
front end) and want consistent TRX reporting without duplicating the parsing/annotation logic in every
consumer repo.

Examples use `<FULL_RELEASE_SHA>` for a reviewed action release; resolve and
verify each action's release separately as described in
[Verifying a pin](action-versioning.md#verifying-a-pin).
Replace SDK placeholders with the consumer's version. Each linked action manifest
is authoritative for inputs, defaults and outputs.

The shared CI and API-test defaults use SDK `11.0.x`; Playwright also defaults
to `net11.0`. Set `target-framework` to the framework containing the generated
Playwright script when it differs. For a `net10.0;net11.0` library, install
both `10.0.x` and `11.0.x` to run tests on both runtimes. SDK setup accepts
comma- or newline-separated versions. Keep existing action pins and explicit
versions until each consumer has a verified migration plan.

## Shared action inventory

| Capability | Actions |
| --- | --- |
| SDK setup | `dotnet-sdk-setup`, `dotnet-node-setup`, `copilot-setup` |
| Build and test | `dotnet-ci`, `dotnet-web-ci`, `dotnet-func-ci`, `dotnet-test`, `run-api-integration-tests` |
| Publish | `dotnet-web-ci`, `dotnet-web-publish`, `publish-nuget-packages` |
| Browser tests | `dotnet-playwright-tests` |

`codequality.yml` composes the CI actions; the analysis workflows accept
caller-specified SDKs and build recipes. `dotnet-node-setup` uses the caller's
`global.json`. This repository has no Dockerfiles or .NET Docker build actions;
container base-image migrations remain the responsibility of consuming repositories.

## `dotnet-node-setup`

Sets up the .NET SDK from `global.json`, Node.js from `.node-version`, npm caching, and NuGet package
caching in one step. Intended for repositories that combine a .NET solution with an npm-managed front
end (e.g. Razor/Blazor apps bundling SCSS/TypeScript).

```yaml
- uses: frasermolyneux/actions/dotnet-node-setup@<FULL_RELEASE_SHA> # dotnet-node-setup/vX.Y.Z
  with:
    npm-cache-dependency-path: src/MyApp/package-lock.json
```

See the [`dotnet-node-setup` manifest](../dotnet-node-setup/action.yml) for its
inputs and resolved SDK output.

Repository-specific steps (npm install, solution build, browser installs, etc.) stay in the consumer
repository; this composite only covers runtime setup and caching.

## `dotnet-test-report`

Parses TRX files into a bounded, schema-1 JSON report, uploads the TRX (and any other
diagnostics) as an artifact, writes a step summary table, and emits `::error` annotations for failures
(optionally mapped back to a repository-relative source file/line).

```yaml
- name: Run Unit tests
  id: tests
  run: dotnet test src/MyApp.Tests --configuration Release --logger trx --results-directory TestResults/Unit

- uses: frasermolyneux/actions/dotnet-test-report@<FULL_RELEASE_SHA> # dotnet-test-report/vX.Y.Z
  if: always()
  with:
    suite: Unit
    results-directory: TestResults/Unit
    run-outcome: ${{ steps.tests.outcome }}
    artifact-name: test-results-Unit
    source-path-pattern: '^src/MyApp\.Tests/.+\.cs$'
```

See the [`dotnet-test-report` manifest](../dotnet-test-report/action.yml) for
inputs and outputs. `allow-multiple` accepts all project/framework TRX files
from one isolated invocation; never point it at a reused results directory.

The report schema is intentionally minimal - `schema`, `suite`, `status`, `reason`, `total`, `executed`,
`passed`, `failed`, `skipped`, `durationSeconds`, `artifactId` - so it is safe to pass between jobs as a
job output and aggregate across suites in a consuming repository. It does not include coverage or
performance-baseline data: repositories that need that (for example a coverage/perf-baseline gate) layer
their own enrichment step on top of this action's `report` output before publishing or gating on it.

Single-file validation is the default. Multi-file mode accepts at most 128 files,
32 MiB per file and 128 MiB combined, with at most one million results. Every file is validated;
one malformed file invalidates the complete report. Counts include separate target-framework runs,
and `durationSeconds` sums their TRX windows, not elapsed wall-clock time. Empty filtered projects
are allowed only when the invocation as a whole executes tests. Zero tests and all-skipped
invocations fail when the test step claimed success.

The original test step must remain authoritative: **do not use `continue-on-error` on it**.
Reporting runs with `if: always()` to retain failure evidence, but a `failure` input does not itself
throw (it reports the already-failed command). Invalid reports from a `success` command do throw.

## `dotnet-test`

The nested reporter resolves from the executing action definition with
`$/dotnet-test-report`, rather than a separately moving reporting tag. The test
package's version filters and release detector include that reporting dependency;
consumer input/output behavior and the default test selection remain unchanged.

Runs the existing `dotnet test` command in a fresh, unique runner-temporary directory, using
automatically generated TRX filenames rather than overwriting one fixed filename across projects
or frameworks. It always reports/uploads evidence after the test command and never suppresses
its failure. It requires an already-configured .NET SDK and repository checkout.

```yaml
- uses: frasermolyneux/actions/dotnet-test@<FULL_RELEASE_SHA> # dotnet-test/vX.Y.Z
  id: tests
  with:
    suite: Unit
    working-directory: src
    artifact-name: test-results-Unit
```

See the [`dotnet-test` manifest](../dotnet-test/action.yml) for inputs and
outputs. Artifact names must be unique within the workflow run, including matrix
jobs. The [coverage tool configuration](../dotnet-test/coverage-tools.json)
owns the collector pin. Browser installation,
coverage profiles, provider import, external-service setup and repository-specific diagnostics remain with consumers.
This runner targets the VSTest/TRX contract; it does not change projects to Microsoft.Testing.Platform.

Optional coverage wraps that same selected test invocation, preserving its configuration,
filter, multi-project/framework reporting and failure propagation. The native XML is retained
with the originating test artifact; `results-directory` allows same-job Sonar import from its
`coverage.cobertura.xml`. Missing/empty/malformed instrumentation fails rather than emitting
zero coverage. `coverage-report` contains collection state, actual checkout revision, tool
version, XML hash and deduplicated instrumented/covered line counts without source filenames.
Revision checks resolve Git from the configured test directory, including custom-path or
independent checkouts; the caller workspace's revision is not substituted for tested source.
These raw counts may include test assemblies; they are not production-only Sonar metrics.
Collection is **not** a claim of provider import. The analysis engine must separately verify
source integrity, the provider's actual import, passing tests and the completed analysis ID.
The default remains disabled, and Windows/.NET Framework coverage needs its own compatible
build/runtime verification rather than being inferred from the SDK fixture.

### Opt in from existing CI composites

`dotnet-ci`, `dotnet-web-ci` and `dotnet-func-ci` support `test-reporting: "true"` and the
`test-report` output. `dotnet-playwright-tests` supports the same opt-in while retaining its
existing solution-wide integration filter. Defaults remain unchanged so repositories without test
projects are not broken by rolling tags. Opted-in repositories must actually execute tests.
Build/version/package/application outputs and artifact names are unchanged.
The reusable `codequality.yml` workflow accepts the same opt-in as a boolean, so analysis builds
can retain the same reporting contract without granting PR-write permissions to build steps.

### Build once and publish multiple web projects

Use `dotnet-ci` once per job, followed by `dotnet-web-publish` for each application.
The checkout, SDKs, restore, Release build and test are shared. Publish requires the
same job and the same project graph, configuration and frameworks already built.
`--no-build` also disables restore; missing required build outputs fail rather
than trigger a rebuild. Callers must not change source or build properties in between.
Explicit `publish-frameworks` publishes into a subdirectory per
framework; omit it for the existing single-framework output layout. The application
artifact keeps the project name and includes hidden files.

```yaml
- id: ci
  uses: frasermolyneux/actions/dotnet-ci@<FULL_RELEASE_SHA> # dotnet-ci/vX.Y.Z
  with:
    dotnet-version: <YOUR_SDK_VERSION>
    skip-nuget-artifact-upload: "true"
    test-reporting: "true"
    test-results-artifact-name: test-results-src
    secondary-test-results-artifact-names: |
      test-results-WebOne
      test-results-WebTwo
- uses: frasermolyneux/actions/dotnet-web-publish@<FULL_RELEASE_SHA> # dotnet-web-publish/vX.Y.Z
  with:
    dotnet-project: WebOne
- uses: frasermolyneux/actions/dotnet-web-publish@<FULL_RELEASE_SHA> # dotnet-web-publish/vX.Y.Z
  with:
    dotnet-project: WebTwo
```

The primary name defaults to `test-results-<src-folder>`. Up to two distinct
newline-separated secondary names upload copies of the same isolated test results,
with seven-day retention. Artifact names must be unique across the workflow run;
upload failures fail the job. With reporting enabled the primary artifact is the
one referenced by the single test report. Without reporting, aliases retain the
legacy TRX upload's missing-file warning behavior. Existing `dotnet-web-ci` and
`dotnet-func-ci` behavior is unchanged.

## `test-results-summary`

Generalizes portal-web's bounded summaries and owned, stale-run-aware PR comment publishing.
Run it in a separate job **without a repository checkout**. Pass `toJSON(needs)` from only the test
jobs. Each job exposes `test_report`, or multiple outputs ending in `_test_report`; build-version
and other unrelated outputs are ignored. Missing/invalid reports are explicit non-success rows,
and failed/cancelled/skipped job outcomes override passing TRX.

```yaml
jobs:
  build-and-test:
    permissions:
      contents: read
    runs-on: ubuntu-latest
    outputs:
      test_report: ${{ steps.ci.outputs.test-report }}
    steps:
      - id: ci
        uses: frasermolyneux/actions/dotnet-ci@<FULL_RELEASE_SHA> # dotnet-ci/vX.Y.Z
        with:
          dotnet-version: <YOUR_SDK_VERSION>
          test-reporting: "true"

  test-results:
    if: always()
    needs: build-and-test
    permissions:
      pull-requests: write
    runs-on: ubuntu-latest
    concurrency:
      group: test-results-${{ github.repository }}-${{ github.event.pull_request.number || github.ref }}
      cancel-in-progress: false
    steps:
      - uses: frasermolyneux/actions/test-results-summary@<FULL_RELEASE_SHA> # test-results-summary/vX.Y.Z
        with:
          jobs: ${{ toJSON(needs) }}
```

The action writes a step summary on every event. It creates/updates a single marker-owned
`github-actions[bot]` comment only on same-repository `pull_request` events, excluding Dependabot
actors/authors. Forks and other events need no write credentials and still receive summaries and
test-job artifacts. It checks the PR head/state before writing and refuses to overwrite a newer
run or attempt. Keep the shown job-level concurrency to serialize same-PR publishers.
`publish-comment: "false"` disables comment publication. API failures fail the isolated publisher
job explicitly; the test/build jobs remain the authoritative gate.

The summary accepts at most 32 jobs/64 reports and outputs at most 32 KiB of sanitized JSON.
It never includes test names, stack traces, arbitrary report fields, or inferred cross-suite totals.
Portal-web keeps its richer coverage/provenance, browser bootstrap and required-suite policy local.

The action also retains `estate-quality.json` in a unique
`mxio-test-evidence-*` artifact for seven days by default. It contains only the
sanitized reports and authoritative job outcomes, plus repository, originating
workflow revision, event/ref, run ID and exact attempt. It never archives the
raw `needs` object, test names, traces or arbitrary outputs. Set
`publish-evidence: "false"` to disable this artifact independently of comments;
`evidence-artifact-id` exposes its ID.

This envelope is not an independent attestation of tested source, coverage
import, or a complete workflow test population. `originSha` is the workflow
context SHA, not proof that a custom checkout tested that revision. Consumers
must independently verify GitHub run/attempt and artifact metadata, qualify
the reviewed producer workflow and actual checkout contract, reject untrusted
PR/branch origins for estate health, and bound archive processing. Evidence
from a failed/skipped job remains non-success even if its test counters passed.

## Validation

`node --test dotnet-test/action.test.js dotnet-test/coverage.test.js dotnet-test/run-tests.test.js dotnet-test-report/report.test.js test-results-summary/summary.test.js` exercises release ordering, parsing,
failure propagation, source annotations, and comment ownership/write-context/stale-run behavior.
The `Test reporting contracts` workflow additionally runs two real xUnit projects targeting
`net10.0` and `net11.0` (SDKs `10.0.x` and `11.0.x`) on Linux and Windows, and asserts that all
four executions and the artifact ID survive.
The evidence round-trip checks the exact uploaded artifact and current run, verifies
the archive digest, and retries only temporary HTTP 404 responses up to six attempts
five seconds apart. Persistent absence, permission errors, and digest mismatches fail;
the test never substitutes local evidence for the downloaded archive.
The coverage smoke uses an independently checked out reviewed revision different from its
caller definition, proving that actual tested-source provenance is preserved, and asserts that
all four executions and real native coverage instrumentation survive. That historical
revision's fixtures target `net9.0` and `net10.0`, so the job also installs SDK `9.0.x` for it.
