# AGENTS.md - actions

This repository publishes reusable composite GitHub Actions for .NET and CMake CI, Terraform automation, Azure deployments, and supporting workflow utilities.

Use `.github/copilot-instructions.md` for repository-wide conventions. This file contains only the portable execution details needed by agents that load `AGENTS.md`.

Follow the shared [delivery workflow](https://github.com/frasermolyneux/.github/blob/main/docs/delivery-workflow.md); this repository's instructions take precedence where they are more specific or stricter.

## Key locations

- `<action-name>/action.yml` - composite action metadata, inputs, outputs, and steps.
- `<action-name>/version.json` - the action folder's independent Nerdbank.GitVersioning baseline.
- [`.github/workflows/actions-versioning.yml`](.github/workflows/actions-versioning.yml) - publishes exact and rolling tags for changed action folders.
- [`docs/action-versioning.md`](docs/action-versioning.md) - tag shapes, release behavior and pin verification.

## Validation

For a changed action, inspect the complete `action.yml`, validate its `version.json`, and run the smallest targeted consumer or command that exercises the changed steps. There is no repository-wide local integration suite for every action.

```powershell
git diff --check
Get-Content <action-name>\version.json -Raw | ConvertFrom-Json
nbgv get-version -p <action-name> -f json
```

Documentation-only Copilot configuration changes do not require action integration tests.

## Repository-specific constraints

- Keep every action self-contained in its folder and preserve the existing composite-action input/output contract unless the change intentionally updates it.
- Keep `fetch-depth: 0` where an action or workflow relies on Nerdbank.GitVersioning or full Git history.
- Pin third-party actions to a full commit SHA, consistent with existing manifests. Reference actions from this repository with commit-bound `$/<path>` references or the full commit SHA of an exact `<folder>/vX.Y.Z` tag with that tag as a comment; rolling tags are not pins. See [Verifying a pin](docs/action-versioning.md#verifying-a-pin).
- Use Azure OIDC or managed identity for Azure authentication. Do not add client secrets, connection strings, tokens, or subscription GUIDs to repository files.
- Update an action folder's `version.json` for feature or breaking changes. Patch tags are generated from commit history.
- Add a new action folder to the `ACTIONS` array in `.github/workflows/actions-versioning.yml`.
- The `repository-analysis` reusable-workflow package is an explicit folder-isolation
  exception; keep its executable dependency digest, version path filters and release
  detector aligned when changing the bundled workflows/helpers.

## Scoped documentation

- [`docs/nerdbank-gitversioning.md`](docs/nerdbank-gitversioning.md) - checkout and NBGV requirements for .NET composites.
- [`docs/codequality.md`](docs/codequality.md) - reusable code-quality workflow contract.
- [`docs/repository-analysis.md`](docs/repository-analysis.md) - visibility-aware scanner
  selection and private execution/publication boundaries for the estate migration.
- [`docs/repository-analysis-local.md`](docs/repository-analysis-local.md) - Pinned local
  scanner execution, source isolation and native-report validation.
- [`docs/repository-analysis-workflows.md`](docs/repository-analysis-workflows.md) - Released
  selected-local-tool matrix, private artifacts and verified public native publishing.
- [`docs/repository-analysis-state.md`](docs/repository-analysis-state.md) - Complete
  selected-tool results, explicit coverage gaps and exact-source weekly freshness.
- [`docs/repository-analysis-sarif.md`](docs/repository-analysis-sarif.md) - Live-public
  native processing verification and exact source/tool/publication identities.
- [`docs/repository-analysis-sonar.md`](docs/repository-analysis-sonar.md) - Pinned
  build-aware public Sonar tasks and explicit collected/imported coverage boundaries.
- [`docs/repository-analysis-codeql.md`](docs/repository-analysis-codeql.md) - Genuine
  selected-native reusable, extraction and build-family acceptance; not full-profile rollout evidence.
- [`docs/repository-publication-origin.md`](docs/repository-publication-origin.md) - Trusted
  metadata-only publication admission and bounded originating-repository lineage proofs.
- [`docs/dotnet-test-reporting.md`](docs/dotnet-test-reporting.md) - .NET test setup/execution, optional native coverage, bounded TRX reporting and isolated PR summary publishing.
- [`docs/publish-nuget-packages.md`](docs/publish-nuget-packages.md) - NuGet trusted publishing prerequisites, package release verification and producer/consumer coordination.
- [`docs/verify-pr-validation.md`](docs/verify-pr-validation.md) - Metadata-only PR Verify source-job verification for an exact head and tested merge.
- [`docs/terraform-standards.md`](docs/terraform-standards.md) - Terraform action contracts and read-only lifecycle and state-lock triage.

## Do not

- Do not modify unrelated action folders while changing a single composite action.
- The Sonar workflow package, like the local workflow package, intentionally owns a
  reviewed dependency closure; align its digest, version filters and release detection.
- The CodeQL package likewise binds its context/state/source/compiler/native-verifier
  closure and remains public-only, independently of Sonar selection.
- Do not add custom Copilot setup unless the repository later requires runtime installation or dependency restore before an agent starts.
