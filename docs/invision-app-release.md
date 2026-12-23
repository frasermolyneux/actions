# Invision app releases

Pin both reusable workflows and the package composite to the full commit SHA of
an exact `invision-app-release/vX.Y.Z` tag. They are released together, and
first-party dependencies use commit-bound `$/` references.

| Caller repository (under `frasermolyneux`) | `app` |
|---|---|
| `invision-xtremeidiots` | `xicommunity` |
| `invision-donations` | `xidonations` |
| `portal-invision` | `portalintegration` |

| Caller event | Entry point | Job permissions | Inputs and behavior |
|---|---|---|---|
| `pull_request` | `invision-app-release` composite | `contents: read` | Rebuilds the PR head package twice, with no release or promotion. |
| `push` on `main` | `.github/workflows/invision-app-release.yml` | `contents: write` | Pass `app`. Publishes `v<version>` only when both the public and long versions in `applications/<app>/data/versions.json` increase. Automatically opens a test delivery PR and queues its squash auto-merge. |
| `workflow_dispatch` on `main` | `.github/workflows/invision-app-promote.yml` | `contents: read` | Pass `app`, `release-tag` (`vX.Y.Z`) and nonempty `reason`. Verifies existing release assets without rebuilding and opens a production delivery PR. |
| `workflow_dispatch` on `main` | `.github/workflows/invision-app-promote.yml` | `contents: read` | Pass `app`, `release-tag`, nonempty `reason` and `test-redelivery: true`. Verifies an existing published release and opens a new test delivery PR without rebuilding or publishing. |

For parity checks in the same PR job, use the SHA-pinned `invision-app-release`
composite after checking out the exact PR head with credential persistence
disabled. Set `stage: package`, `app` and `source-commit` (the PR head SHA).
Its `package-directory` output points to the archive and manifest.

The archive is `<app>-<longVersion>.tar`. It contains sorted, tracked regular
files relative to the app root, including `Application.php` and
`data/application.json`, but excluding `dev/`. The package uses the forum
installer's native path rules and 64 MiB archive limit. Ownership and timestamps
are zeroed. `manifest.json` binds the app,
public version, integer `longVersion`, archive SHA-256, source repository,
source commit and release tag (`schemaVersion: 1`). Release retries reuse an
existing release only when its assets and tag match. A partially uploaded draft
or conflicting tag must be investigated; the workflow never overwrites assets.
Package verification does not prove equivalence to a native Invision ACP export.
Package verification and publication reject upgrade metadata whose ID or display
name disagrees with the upgrade directory or `data/versions.json`.
Publication also rejects a missing tracked `lang.json` or `widgets.json` when
`setup/upg_<longVersion>/data.json` enables that step for a version newer than
the push base and up to the newly published version. This does not reinterpret
preserved historical upgrade metadata.

For production promotion and manual test redelivery, set the caller repository variable
`INVISION_PRODUCTION_ALLOWED_ACTORS` to a JSON array of GitHub logins, for example
`["frasermolyneux"]`. Both the original actor and the triggering actor must match,
including on reruns. An empty allowlist denies dispatch.

The test-redelivery dispatch runs at current main; the archived source is the
release tag's commit, which may be older than the dispatch revision. The
published manifest, archive digest and tag commit must agree. Each deliberate
dispatch creates a new run-based request ID; it does not retry or clear the
terminal state or holds of a previous installation.

The caller repository must configure the `forum-release` environment with
deployment restricted to `main`, the `FORUM_RELEASE_APP_ID` environment variable
and the `FORUM_RELEASE_APP_PEM` environment secret. The `xi-forums-release`
GitHub App installation covers `xi-forums-test` and `xi-forums`, with Contents
and Pull requests write permissions. The workflow requires nonempty credentials
and mints a token restricted to the one destination only after admission and
verification.

The automatic release caller and both manual delivery callers must pass
the named secret to their reusable workflow job, even when it exists only in
the environment:

```yaml
    secrets:
      FORUM_RELEASE_APP_PEM: ${{ secrets.FORUM_RELEASE_APP_PEM }}
```

The shared release workflow forwards it again to the nested promotion workflow.
GitHub selects the `forum-release` environment secret in the promotion job.
Secret metadata alone does not establish that the credential is nonempty or
valid; do not print the key while diagnosing a failure. The `v2` contract
requires the named secret mapping on both callers.

Each delivery creates a single PR commit adding only
`refresh-requests/<run_id>-<run_attempt>.json` and
`invision-app-releases/<app>/<run_id>-<run_attempt>.tar`. The request binds the
request ID, destination workload, archive path, release manifest identity,
request time, triggering actor and reason. The tar is copied byte-for-byte; it
is never extracted during delivery. This workflow never connects to the servers.

Test delivery then uses the same `xi-forums-release` installation token, which
is restricted to `xi-forums-test`. It queues GitHub native squash auto-merge on
the PR node with `expectedHeadOid` set to the commit it just created. That
binding is checked only at enablement. Later pushes to the branch and the
merge itself are governed by `xi-forums-test`'s ruleset (a PR plus the required
`validate` check) and its base-branch validator for App PRs. If GitHub refuses
to queue the merge, or reports a different head or method, the run fails and
leaves the already-open PR link in its log and `pull-request-url` output. It
never falls back to a direct merge; the normal reviewed PR merge remains
available after its required checks succeed. Production delivery never requests
auto-merge, so its PR waits for a manual merge. A queued or completed merge
authorizes installation, but the Ansible consumer determines whether
installation actually happens.
