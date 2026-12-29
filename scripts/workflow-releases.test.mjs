import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const root = new URL("../", import.meta.url);
const read = (file) => readFile(new URL(file, root), "utf8");
const release = await read(".github/workflows/actions-versioning.yml");
const order = /ACTIONS=\(([\s\S]*?)\)/.exec(release)[1].trim().split(/\s+/);

const bash = process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : "bash";

function stepScript(name) {
  const lines = release.split(/\r?\n/);
  let index = lines.indexOf(`      - name: ${name}`);
  assert.ok(index >= 0, name);
  index = lines.indexOf("        run: |", index) + 1;
  const body = [];
  for (; index < lines.length && (lines[index] === "" || lines[index].startsWith("          ")); index++) {
    body.push(lines[index].slice(10));
  }
  return body.join("\n");
}

// A repository where every package is released at v1.0.0, with a bare origin.
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = path.join(dir, "work");
  const git = (...args) => execFileSync("git", args, { cwd: work, encoding: "utf8", stdio: "pipe" }).trim();
  const write = (file, content) => {
    mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    writeFileSync(path.join(work, file), content);
  };
  const commit = (file, content = "changed") => {
    write(file, content);
    git("add", "-A");
    git("commit", "-qm", file);
  };

  mkdirSync(path.join(dir, "bin"), { recursive: true });
  writeFileSync(path.join(dir, "bin", "nbgv"),
    '#!/usr/bin/env bash\njq \'{MajorMinorVersion: .version}\' "$3/version.json"\n', { mode: 0o755 });
  execFileSync("git", ["init", "-q", "--bare", "origin.git"], { cwd: dir });
  execFileSync("git", ["init", "-q", "work"], { cwd: dir });
  for (const [key, value] of [["user.name", "t"], ["user.email", "t@example.com"],
    ["commit.gpgsign", "false"], ["tag.gpgsign", "false"], ["core.autocrlf", "false"]]) {
    git("config", key, value);
  }
  git("remote", "add", "origin", "../origin.git");
  for (const name of order) write(`${name}/version.json`, '{"version":"1.0"}');
  commit("README.md");
  for (const name of order) {
    for (const version of ["v1", "v1.0", "v1.0.0"]) git("tag", `${name}/${version}`);
  }
  git("push", "-q", "origin", "HEAD:refs/heads/main", "--tags");

  const run = (script, env) => execFileSync(bash, ["-c", `export PATH="$(cd ../bin && pwd):$PATH"\n${script}`],
    { cwd: work, encoding: "utf8", stdio: "pipe", env: { ...process.env, ...env } });
  const detect = () => {
    const output = path.join(dir, "output");
    writeFileSync(output, "");
    run(stepScript("Detect changed actions"), { GITHUB_OUTPUT: output.replaceAll("\\", "/") });
    return readFileSync(output, "utf8").trim().replace("actions=", "").split(" ").filter(Boolean);
  };
  const publish = (actions) => run(stepScript("Tag updated actions"), { CHANGED_ACTIONS: actions.join(" ") });
  const remote = () => Object.fromEntries(git("ls-remote", "--tags", "origin").split("\n")
    .map((line) => line.split("\trefs/tags/").reverse()));
  return { git, commit, detect, publish, remote };
}

test("release reconciliation recovers unprocessed changes once without moving existing releases", (t) => {
  const repo = fixture(t);
  const before = repo.remote();
  // Two merges that never raised a push run.
  repo.commit(".github/workflows/devops-secure-scanning.yml");
  repo.commit("terraform-plan-storage/action.yml");
  const head = repo.git("rev-parse", "HEAD");

  const selected = repo.detect();
  assert.deepEqual(selected, ["devops-secure-scanning", "terraform-plan-storage", "terraform-apply",
    "terraform-import", "terraform-plan", "terraform-plan-and-apply", "terraform-plan-readonly"]);
  repo.publish(selected);

  const after = repo.remote();
  for (const name of selected) {
    for (const version of ["v1", "v1.0", "v1.0.1"]) assert.equal(after[`${name}/${version}`], head);
  }
  for (const [tag, sha] of Object.entries(before)) {
    if (!selected.some((name) => tag === `${name}/v1` || tag === `${name}/v1.0`)) assert.equal(after[tag], sha, tag);
  }
  assert.deepEqual(repo.detect(), []);
});

test("release publication never overwrites a patch tag or leaves rolling tags partly moved", (t) => {
  const repo = fixture(t);
  const original = repo.git("rev-parse", "HEAD");
  repo.commit("cmake-ci/action.yml");
  // The next patch exists on the remote but is unknown to this checkout.
  repo.git("push", "-q", "origin", `${original}:refs/tags/cmake-ci/v1.0.1`);
  const before = repo.remote();

  assert.throws(() => repo.publish(repo.detect()));
  assert.deepEqual(repo.remote(), before);
});

test("release versions follow version.json and reject one behind the latest release", (t) => {
  const repo = fixture(t);
  repo.commit("cmake-ci/version.json", '{"version":"1.1"}');
  repo.publish(repo.detect());
  assert.equal(repo.remote()["cmake-ci/v1.1.0"], repo.git("rev-parse", "HEAD"));
  assert.equal(repo.remote()["cmake-ci/v1"], repo.git("rev-parse", "HEAD"));

  repo.commit("cmake-ci/version.json", '{"version":"1.0"}');
  const before = repo.remote();
  assert.throws(() => repo.publish(repo.detect()), ({ stdout }) => /behind released cmake-ci\/v1\.1\.0/.test(stdout));
  assert.deepEqual(repo.remote(), before);
});

test("reusable workflow packages cover their actual first-party dependencies in release order", async () => {
  for (const [name, workflow, dependencies] of [
    ["codequality", ".github/workflows/codequality.yml",
      ["dotnet-ci", "dotnet-web-ci", "dotnet-func-ci", "dotnet-sdk-setup", "dotnet-test",
        "dotnet-test-report", "nbgv-metadata", "test-results-summary"]],
    ["devops-secure-scanning", ".github/workflows/devops-secure-scanning.yml", ["scanner-sarif-policy"]],
  ]) {
    const version = JSON.parse(await read(`${name}/version.json`));
    const marker = `"$ACTION" == "${name}"`;
    const section = release.slice(release.indexOf(marker));
    const pattern = new RegExp(/PATTERN='([^']+)'/.exec(section)[1]);
    assert.ok(order.includes(name));
    for (const dependency of dependencies) {
      assert.ok(order.indexOf(dependency) >= 0 && order.indexOf(dependency) < order.indexOf(name));
    }
    for (const file of [`${name}/version.json`, workflow, ...dependencies.map((d) => `${d}/action.yml`)]) {
      assert.ok(version.pathFilters.some((filter) => file === filter.slice(2) || file.startsWith(filter.slice(2) + "/")), file);
      assert.match(file, pattern);
    }
    assert.doesNotMatch(".github/workflows/unrelated.yml", pattern);
    const text = await read(workflow);
    const internal = [...text.matchAll(/uses:\s+\$\/([^\s]+)/g)].map((match) => match[1]);
    for (const dependency of internal) assert.ok(dependencies.includes(dependency), dependency);
  }
});

test("updated composite dependencies retain reviewed complete SHA pins", async () => {
  for (const file of ["apim-api-import", "dotnet-ci", "dotnet-func-ci", "dotnet-web-ci", "dotnet-playwright-tests"]) {
    const text = await read(`${file}/action.yml`);
    const refs = [...text.matchAll(/uses:\s+frasermolyneux\/actions\/[^\s]+/g)];
    assert.ok(refs.length > 0);
    assert.ok(refs.every(([ref]) => /@[a-f0-9]{40}$/.test(ref)), file);
  }
});

test("SDK consumers release when their commit-bound setup dependency changes", async () => {
  const marker = '"$ACTION" == "dotnet-ci" ||';
  const section = release.slice(release.indexOf(marker));
  assert.ok(release.includes(marker));
  assert.match(section, /PATTERN="\^\(\$\{ACTION\}\|dotnet-sdk-setup\)\/"/);
  for (const name of ["dotnet-ci", "dotnet-func-ci", "dotnet-web-ci", "dotnet-playwright-tests"]) {
    const version = JSON.parse(await read(`${name}/version.json`));
    assert.ok(version.pathFilters.includes(":/dotnet-sdk-setup"), name);
    assert.ok(order.indexOf("dotnet-sdk-setup") < order.indexOf(name), name);
    assert.match(await read(`${name}/action.yml`), /uses:\s+\$\/dotnet-sdk-setup/);
  }
});
