# Repository CodeQL analysis

`.github/workflows/repository-analysis-codeql.yml` is the selected-native
component, released with the `repository-analysis-codeql` folder. Foreign
callers must pin the full commit SHA of a published, exact
`repository-analysis-codeql/vX.Y.Z` release (exact patch tags remain supported);
mutable foreign branches are rejected before source checkout. Its required
inputs are the catalog `profile` and actual originating `expected-sha`. Compiled
profiles also declare their original `build` JSON and `source-directory`, using
the SDK, Windows Framework or CMake recipe contract documented for Sonar.
CodeQL eligibility does **not** depend on Sonar selection or credentials.
SHA admission checks the authenticated called definition against a live exact
lightweight package patch tag and fails closed if release lookup fails.

Metadata-only planning resolves live visibility, immutable called definition,
run attempt and actual/logical source before initializing licensed tooling.
Private or unsupported profiles emit an explicit empty native selection:
they never enter the native job and do not publish private SARIF. Public source
authorization retains the verified personal owner, Copilot, Dependabot and
repository-standards App
author/actor checks, including reruns, current non-draft PR head and same-repository
origin. SDK setup precedes manual CodeQL initialization. The analysis-only build
preserves original compilation commands and receives no Sonar or deployment token.

Each selected language must genuinely archive unchanged maintained source before
publication. Initialization explicitly disables overlay database reuse: cached overlay
archives can retain base-revision workflow bytes instead of the actual checkout.
Production and fixture acceptance require fresh full-source extraction, never an
exception to byte equality for cached files.
JavaScript and TypeScript capability counts come from separately
identified **archived** files, not tracked candidates, estimates or diagnostic
SARIF result counts. Archived Vue and HTML/XHTML containers are classified from
their byte-verified embedded script language/type and actual inline content;
ordinary data, external-script references, empty or unsupported-language sections
do not fabricate JS/TS coverage. Conflicting explicit MIME/language declarations
or competing `lang`/`language` attributes fail instead of overriding one another;
Vue's intentional TypeScript `type="module"` case remains supported.
Each file counts at most once per capability, and
a container with both languages can legitimately count once for each. Native
archive counts remain source-file evidence, not evaluated-line or AST percentages.
A missing selected capability cannot complete. Reauthorization
precedes upload; independently verified native processing supplies the actual
finding count, analysis ID, source and producing job. The isolated per-language
reports and selected set bind the exact originating run/attempt, policy and
complete executable definition digest. No database or source archive is retained.

The selected set is `repository-analysis-codeql-set-v1`, with
`fullProfileEvidence: false`. It does not replace local analysis, Sonar, coverage,
authenticated freshness reuse or full-profile acceptance. Caller migration must
retain any required original producer until its immutable replacement actually
publishes verified current-source native results.

## Integration acceptance

[`repository-analysis-codeql-tests.yml`](../.github/workflows/repository-analysis-codeql-tests.yml)
exercises the pinned CodeQL action and bundle. This is integration acceptance for the estate engine workstream,
including the actual selected-native reusable for maintained source, not adoption
of a complete estate profile. Existing SDK/Framework/C++ fixture acceptance remains
compiler-family evidence, not a foreign production scan.
The SDK fixture targets both `net10.0` and `net11.0`, but its source archive
does not identify which framework's compilation produced each archived file.
It is not proof of .NET 11 semantic extraction or supported CodeQL coverage.
GitHub's [supported languages and frameworks](https://codeql.github.com/docs/codeql-overview/supported-languages-and-frameworks/)
currently lists C# through 14 and .NET through 10. Until .NET 11 support is
documented and independently validated, retain the existing producer and do
not use this fixture as .NET 11 rollout acceptance.

For compatible multi-target libraries, a separate manually configured CodeQL
producer can potentially build the `net10.0` target using a supported SDK and
language version. Verify the complete project graph and actual native processing
for each consumer; framework-conditional and generated .NET 11 code remains
outside that evidence. The shared build recipe currently has no target-framework
selection, so installing only SDK 10 does not select `net10.0` from a
multi-target project. Do not remove the existing check on that assumption.

Separate Vue JavaScript-only and TypeScript-only fixture jobs require genuine
CodeQL database archive bytes and distinct capability counts. They also disable
database/SARIF publication and are fixture acceptance, never full-profile evidence.

Live metadata must identify a public repository with the selected language before
initialization. Private, unknown and foreign pull-request sources cannot enter
these jobs. Queries run without automatic database or SARIF publication.

For maintained Actions, JavaScript and Python source, the verifier checks the
actual checkout revision, unchanged tracked files, observed CLI version, queried
SARIF invocation and native database archive. Selected archived source bytes must
match their tracked checkout bytes under a single native archive root.
Overlapping repository paths use the longest candidate suffix, retaining duplicate
and mixed-root refusal. JavaScript candidate selection reads the actual pinned
bundle's complete `file_types` declaration, including Vue, HTML/XHTML and data
formats, rather than treating a hand-maintained JS/TS suffix subset as complete.
The resolved database source location must identify the actual runner checkout.
The shared source gate also rejects ordinary and Git-ignored untracked files
outside known dependency/compiler output directories before proof creation and
native publication. This gate does not infer safe source from a partial extension
list; generated build outputs remain explicitly distinguished from maintained source.
Estimated baseline lines are not extraction
evidence. Archive file counts are not evaluated-line or coverage percentages.
The raw SARIF `resultCount` can include diagnostic results and is not a native
security-alert count; alert disposition belongs to the processed provider output.
Live-public eligibility is checked again before the validated SARIF upload; the
existing native verifier independently binds processing, source and publication.

Separate SDK .NET, Windows Framework 4.8 and C++ fixtures exercise manual
extraction around the preserved analysis-only restore/build/test commands.
Fixture query output and databases are **never uploaded** to native code scanning.
Their bounded proof artifacts explicitly identify fixture-only scope.
Artifacts stay in the originating repository; the workflow defines retention. Raw
database archives and source bytes are not copied into proof artifacts.

Every proof records `fullProfileEvidence: false`. A successful fixture or
individual language cannot satisfy full-profile freshness, Sonar coverage import,
consumer rollout or final estate acceptance.

```powershell
python -m unittest discover -s repository-analysis-codeql -p 'test_*.py'
node --test repository-analysis-codeql/engine.test.mjs repository-analysis-codeql/workflow.test.mjs repository-analysis-codeql/extractor.test.mjs
node --check repository-analysis-codeql/integration.mjs
```

The hosted workflow is required for genuine extraction, query and native
publication evidence; local synthetic archive tests are only boundary contracts.
