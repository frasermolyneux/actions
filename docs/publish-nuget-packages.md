# NuGet package publishing

`publish-nuget-packages/v3` publishes packages and symbols to NuGet.org using
GitHub OIDC and NuGet trusted publishing only. This is a breaking change from v2:
the caller must supply `nuget-user` and grant the publishing job
`id-token: write`. A caller-provided `NUGET_API_KEY` is no longer used, even if
OIDC login fails or returns no key. There is no stored-key fallback.

## Caller prerequisites

- Configure a [NuGet trusted publishing policy](https://learn.microsoft.com/nuget/nuget-org/trusted-publishing)
  matching the originating repository, caller workflow filename and environment
  (if the policy specifies one). Use the NuGet username of the **policy creator**,
  which is not necessarily the package owner. The shared action does not create
  or modify policies.
- Grant the publishing job `id-token: write` and `contents: read`. Composites cannot
  grant these permissions themselves; reusable-workflow callers must also allow
  them. Keep existing publication admission and environment protections.
- Provide a runner with Bash and the .NET SDK, plus support for the pinned
  checkout and artifact actions. The login action uses **Node 24**, which requires
  Actions Runner **v2.327.1 or later**. The reported private ARC runner v2.338.2
  exceeds that minimum; its image must still provide Bash and .NET.
- Supply an artifact containing the `.nupkg` and optional `.snupkg` files. For
  cross-run downloads, retain `artifact-run-id` and a `github-token` authorized to
  read that run's artifacts (normally `actions: read`).

```yaml
jobs:
  publish:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - name: Publish packages
        uses: frasermolyneux/actions/publish-nuget-packages@<FULL_RELEASE_SHA> # publish-nuget-packages/vX.Y.Z
        with:
          nuget-user: your-policy-creator
          artifact-name: nuget-packages
```

Replace `<FULL_RELEASE_SHA>` with the full commit SHA of a released exact
`publish-nuget-packages/v3.Y.Z` tag, checked as described in
[Verifying a pin](action-versioning.md#verifying-a-pin); `v3` is a moving major
alias, not a pin. Never predict a patch suffix: the main-push versioning
workflow allocates it.

## Inputs and migration

| Input | Requirement / default |
|---|---|
| `nuget-user` | Required; NuGet trusted publishing policy creator username |
| `artifact-name` | Required; artifact containing packages |
| `artifact-run-id` | Optional; empty means the current workflow run |
| `github-token` | Optional; required for cross-run artifact downloads |
| `artifact-output-path` | Optional; defaults to `.` |
| `perform-checkout` | Optional; defaults to `"true"`; use `"false"` only after checkout with `fetch-depth: 0` |

When migrating from v2, add the username and job permission and stop passing the
stored key to this action. Consumer repository changes and credential retirement
are separate rollout work; releasing v3 does not change existing v2 consumers.
The action has no outputs and never exports the ephemeral key through
`GITHUB_ENV`, action outputs or artifacts.

## Authentication and preserved publishing behavior

After optional checkout and either current-run or cross-run artifact download,
the action invokes official
[`NuGet/login` v1.2.0](https://github.com/NuGet/login/releases/tag/v1.2.0),
pinned to reviewed commit
`8d196754b4036150537f80ac539e15c2f1028841`. The manifest and distributed
`dist/index.js` entrypoint were reviewed at that commit: it requests the
`https://www.nuget.org` audience, exchanges the OIDC token at
`https://www.nuget.org/api/v2/token`, masks the returned key, sets
`NUGET_API_KEY` as a step output and fails on missing username/OIDC, rejected
exchange or a missing key. No custom endpoint or audience is exposed here.
Login is immediately before the push step, keeping the key's lifetime away from
checkout, downloads and builds.

Only the push step receives that output as its local `NUGET_API_KEY` environment
variable, overriding any inherited value. An empty output fails before invoking
`dotnet`. Neither the username nor artifact path is interpolated into shell code.
The quoted key and path remain literal arguments, including shell metacharacters.

The action pushes `**/*.nupkg` with `--skip-duplicate --no-symbols`, followed
by any `**/*.snupkg` with `--skip-duplicate`. Symbols are attempted even when
all packages already exist, allowing a retry to recover a missing symbol upload.
This avoids both duplicate automatic symbol pushes and dependence on localized
CLI success text. Package and symbol push failures fail the action; login failure
prevents the push step entirely. A successful command can include duplicate
warnings, so it is not proof that every package was newly uploaded.

The focused contract suite runs with
`python -m unittest discover -s scripts -p 'test_publish_nuget_packages.py'`.
It executes the production Bash push script with a fake `dotnet`, without
requesting OIDC tokens or publishing packages. It also runs the real .NET CLI
against an isolated local HTTP feed for new and duplicate package/symbol pushes;
no NuGet.org upload is performed. A real package publish additionally
depends on the consumer's matching NuGet policy and job identity.

Node 24 runner support is documented in the
[Actions Runner v2.327.1 release](https://github.com/actions/runner/releases/tag/v2.327.1).

## Verifying a release

A successful publishing workflow is not proof that the intended packages reached
NuGet.org.

**Before publishing**, inspect every `.nupkg` in the artifact and compare it with
the last published version of the same package ID:

- the package IDs and versions are the intended ones, with none missing or extra;
- the target-framework asset folders under `lib/` and `ref/`. Removing a target
  framework that consumers still use is a breaking change for that version line,
  even when the code is unchanged;
- the dependency groups in the `.nuspec`, per target framework.

A `.nupkg` is a zip archive:

```bash
unzip -Z1 My.Package.1.2.3.nupkg | grep -E '^(lib|ref)/' | cut -d/ -f1-2 | sort -u
unzip -p My.Package.1.2.3.nupkg '*.nuspec'
```

Also check the caller's actual `with:` values against the inputs and defaults in
`publish-nuget-packages/action.yml` at the pinned SHA, not on `main`: defaults can
differ between releases, and GitHub only warns about an unknown input.

**After publishing**:

- Confirm the publish step actually ran. A caller's workflow can succeed while
  skipping publication, for example when its release job only runs for a tag that
  was not present, so check the publish job and step rather than the run result.
- The push uses `--skip-duplicate`, so success may mean the version already
  existed. Confirm that each exact expected version is in the full v3
  flat-container index for the lower-cased package ID, allowing a few minutes for
  indexing. The index lists normalized, lower-cased versions without build
  metadata (for example, `1.2.0.0` is listed as `1.2.0`):

  ```bash
  ID=$(printf '%s' "My.Package" | tr '[:upper:]' '[:lower:]')
  VERSION="1.2.3"
  curl -fsS "https://api.nuget.org/v3-flatcontainer/$ID/index.json" |
    jq -e --arg v "$VERSION" 'any(.versions[]; . == $v)'
  ```

  The check exits non-zero when the version or package ID is absent.

- Inspect the published package, not only the local artifact: download
  `https://api.nuget.org/v3-flatcontainer/$ID/$VERSION/$ID.$VERSION.nupkg` and
  repeat the checks above. A skipped duplicate means the feed holds an earlier
  build of that version.
- Where practical, restore and build a representative consumer of the new version
  for each supported target framework.
