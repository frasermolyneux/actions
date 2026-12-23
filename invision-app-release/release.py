import argparse
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
from datetime import datetime, timezone


OWNER = "frasermolyneux"
APPS = {
    "xicommunity": "invision-xtremeidiots",
    "xidonations": "invision-donations",
    "portalintegration": "portal-invision",
}
DESTINATIONS = {"test": "xi-forums-test", "production": "xi-forums"}
VERSION = r"(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){2}"
LONG_VERSION = r"[1-9][0-9]{0,9}"
SHA = r"[0-9a-f]{40}"
MAX_LONG_VERSION = 2_147_483_647
MAX_ARCHIVE = 64 * 1024 * 1024
MAX_METADATA = 64 * 1024
MAX_MEMBERS = 10_000
TAR_ROOTS = {
    "Application.php", "api", "data", "extensions", "hooks", "interface", "listeners",
    "modules", "setup", "sources", "tasks", "views", "widgets",
}
MANIFEST_FIELDS = {
    "schemaVersion", "app", "version", "longVersion", "sha256", "sourceRepository",
    "sourceCommit", "releaseTag",
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def command(*args, data=None):
    return subprocess.run(args, input=data, stdout=subprocess.PIPE, check=True).stdout


def git(*args):
    return command("git", *args)


def gh(*args):
    return command("gh", *args)


def api(path, payload=None):
    if payload is None:
        return json.loads(gh("api", path))
    return json.loads(command("gh", "api", "--method", "POST", path, "--input", "-",
                              data=json.dumps(payload).encode()))


def source_repository(app):
    require(app in APPS, "Unknown Invision app")
    repo = os.environ["GITHUB_REPOSITORY"]
    require(repo == f"{OWNER}/{APPS[app]}", "App does not match the caller repository")
    return repo


def app_versions(revision, root):
    versions = json.loads(git("show", f"{revision}:{root}/data/versions.json"))
    require(isinstance(versions, dict) and versions and all(
        re.fullmatch(LONG_VERSION, key) and int(key) <= MAX_LONG_VERSION
        and isinstance(value, str) and re.fullmatch(VERSION, value)
        for key, value in versions.items()
    ), "Expected numeric Invision long versions mapped to X.Y.Z versions")
    return versions


def app_version(revision, root):
    versions = app_versions(revision, root)
    long_version = max(versions, key=int)
    return versions[long_version], long_version


def safe_path(name):
    parts = name.split("/")
    return len(name) <= 240 and parts[0] in TAR_ROOTS and all(
        re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9._-]*", part) for part in parts
    )


def require_upgrade_metadata(entries, versions, previous_long_version, long_version):
    for path, (_, oid) in entries.items():
        match = re.fullmatch(r"setup/upg_([1-9][0-9]{0,9})/data\.json", path)
        if not match:
            require(not re.fullmatch(r"setup/upg_[^/]+/data\.json", path),
                    f"Invalid upgrade directory: {path}")
            continue
        upgrade_version = int(match[1])
        upgrade = json.loads(git("cat-file", "blob", oid))
        require(isinstance(upgrade, dict) and type(upgrade.get("id")) is int
                and upgrade["id"] == upgrade_version and match[1] in versions
                and upgrade.get("name") == versions[match[1]],
                f"Upgrade metadata does not match data/versions.json: {path}")
        if previous_long_version is None or not previous_long_version < upgrade_version <= long_version:
            continue
        directory = path.removesuffix("data.json")
        steps = upgrade.get("steps", {})
        require(isinstance(steps, dict), f"Invalid upgrade steps in {path}")
        for step in ("lang", "widgets"):
            enabled = steps.get(step, False)
            require(type(enabled) is bool, f"Invalid {step} upgrade flag in {path}")
            require(not enabled or f"{directory}{step}.json" in entries,
                    f"Enabled upgrade step is missing {directory}{step}.json")


def package(app, commit, output, version, long_version, repo, *, previous_long_version=None):
    root = f"applications/{app}"
    metadata = json.loads(git("show", f"{commit}:{root}/data/application.json"))
    require(metadata.get("app_directory") == app, "Invision metadata names a different app")
    entries = {}
    for entry in git("ls-tree", "-r", "-z", commit, "--", root + "/").split(b"\0"):
        if not entry:
            continue
        header, full_path = entry.split(b"\t", 1)
        mode, kind, oid = header.decode("ascii").split()
        name = full_path.decode("utf-8").removeprefix(root + "/")
        if name == "dev" or name.startswith("dev/"):
            continue
        require(safe_path(name) and kind == "blob" and mode in {"100644", "100755"},
                f"Unsupported archive entry: {name!r}")
        require(name not in entries, f"Duplicate archive entry: {name!r}")
        entries[name] = (mode, oid)
    require(len(entries) <= MAX_MEMBERS, "Archive contains too many entries")
    require({"Application.php", "data/application.json", "data/versions.json"} <= entries.keys(),
            "Archive is missing native Invision metadata")
    require_upgrade_metadata(entries, app_versions(commit, root), previous_long_version, int(long_version))

    output.mkdir()
    archive = output / f"{app}-{long_version}.tar"
    with tarfile.open(archive, "w", format=tarfile.USTAR_FORMAT) as tar:
        for name, (mode, oid) in sorted(entries.items()):
            content = git("cat-file", "blob", oid)
            if name in {"data/application.json", "data/versions.json"}:
                require(len(content) <= MAX_METADATA, f"Native metadata exceeds size limit: {name}")
            member = tarfile.TarInfo(name)
            member.mode = int(mode[-3:], 8)
            member.size = len(content)
            tar.addfile(member, io.BytesIO(content))
    require(archive.stat().st_size <= MAX_ARCHIVE, "Archive exceeds the installer size limit")
    write_json(output / "manifest.json", {
        "schemaVersion": 1, "app": app, "version": version, "longVersion": int(long_version),
        "sha256": digest(archive), "sourceRepository": repo, "sourceCommit": commit,
        "releaseTag": f"v{version}",
    })
    return archive


def digest(path):
    sha256 = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            sha256.update(chunk)
    return sha256.hexdigest()


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8", newline="\n")


def version_change(before, commit, root):
    require(re.fullmatch(SHA, before) and before != "0" * 40, "Missing main push base")
    require(git("merge-base", before, commit).decode().strip() == before,
            "Release requires a fast-forward main push")
    previous = app_version(before, root)
    current = app_version(commit, root)
    if current == previous:
        return None
    require(int(current[1]) > int(previous[1]) and
            tuple(map(int, current[0].split("."))) > tuple(map(int, previous[0].split("."))),
            "Both Invision versions must increase before publishing")
    return int(previous[1]), *current


def validate_tag(tag):
    require(re.fullmatch(f"v{VERSION}", tag), "Expected release tag vX.Y.Z")


def validate_assets(app, repo, tag, directory):
    manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
    require(isinstance(manifest, dict) and manifest.keys() == MANIFEST_FIELDS
            and type(manifest.get("schemaVersion")) is int and manifest["schemaVersion"] == 1
            and manifest.get("app") == app and manifest.get("sourceRepository") == repo
            and manifest.get("releaseTag") == tag and manifest.get("version") == tag[1:]
            and type(manifest.get("longVersion")) is int and 0 < manifest["longVersion"] <= MAX_LONG_VERSION
            and re.fullmatch(SHA, str(manifest.get("sourceCommit"))),
            "Release manifest does not match the requested app, repository or tag")
    archive = directory / f"{app}-{manifest['longVersion']}.tar"
    require(0 < archive.stat().st_size <= MAX_ARCHIVE, "Release archive is empty or exceeds the installer size limit")
    require(digest(archive) == manifest.get("sha256"), "Release archive does not match the manifest digest")
    return manifest, archive


def download_assets(app, repo, tag, directory, *, draft_commit=None):
    validate_tag(tag)
    release = json.loads(gh("release", "view", tag, "--repo", repo,
                           "--json", "isDraft,isPrerelease,assets,targetCommitish"))
    require(not release["isPrerelease"] and (draft_commit is not None or not release["isDraft"]),
            "Delivery requires a published, non-prerelease GitHub release")
    if release["isDraft"]:
        require(release["targetCommitish"] == draft_commit, "Draft release targets a different commit")
    assets = sorted(asset["name"] for asset in release["assets"])
    archives = [name for name in assets if re.fullmatch(f"{app}-{LONG_VERSION}\\.tar", name)]
    require(len(archives) == 1 and len(assets) == 2 and "manifest.json" in assets,
            "Release must contain exactly a manifest and the app archive")
    directory.mkdir()
    for name in ("manifest.json", archives[0]):
        gh("release", "download", tag, "--repo", repo, "--dir", str(directory), "--pattern", name)
    manifest, archive = validate_assets(app, repo, tag, directory)
    if not release["isDraft"]:
        target = api(f"repos/{repo}/git/ref/tags/{tag}")["object"]
        while target["type"] == "tag":
            target = api(f"repos/{repo}/git/tags/{target['sha']}")["object"]
        require(target["type"] == "commit" and target["sha"] == manifest["sourceCommit"],
                "Release tag does not resolve to the manifest source commit")
    return manifest, archive, release["isDraft"]


def release_app(app, repo, work):
    require(os.environ["GITHUB_EVENT_NAME"] == "push", "Releases must run on a main push")
    commit = os.environ["GITHUB_SHA"]
    require_checkout(commit)
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
    current = version_change(event["before"], commit, f"applications/{app}")
    if current is None:
        print("Invision version unchanged; nothing to publish")
        return
    previous_long_version, version, long_version = current
    output = work / "package"
    archive = package(app, commit, output, version, long_version, repo,
                      previous_long_version=previous_long_version)
    tag = f"v{version}"
    if git("tag", "--list", tag).strip():
        require(git("rev-parse", f"refs/tags/{tag}^{{commit}}").decode().strip() == commit,
                "Existing release tag resolves to another commit")
    releases = gh("api", "--paginate", f"repos/{repo}/releases?per_page=100",
                  "--jq", ".[].tag_name").decode().splitlines()
    if tag not in releases:
        gh("release", "create", tag, str(archive), str(output / "manifest.json"), "--repo", repo,
           "--target", commit, "--title", tag, "--draft", "--notes", f"Invision app {app} {version}")
    manifest, _, is_draft = download_assets(app, repo, tag, work / "release", draft_commit=commit)
    require(manifest == json.loads((output / "manifest.json").read_text(encoding="utf-8")),
            "An existing release uses the same version but does not match this build")
    if is_draft:
        gh("release", "edit", tag, "--repo", repo, "--draft=false")
        published, _, _ = download_assets(app, repo, tag, work / "published")
        require(published == manifest, "Published release does not match the verified draft")
    set_output("release-tag", tag)


def set_output(key, value):
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as file:
        print(f"{key}={value}", file=file)


def authorize_delivery(target, test_redelivery=False):
    event = os.environ["GITHUB_EVENT_NAME"]
    if target == "test" and event == "push" and not test_redelivery:
        return
    require(event == "workflow_dispatch" and
            ((target == "test" and test_redelivery) or (target == "production" and not test_redelivery)),
            "Delivery requires a main push or an explicit manual promotion or test redelivery")
    actors = json.loads(os.environ.get("INVISION_PRODUCTION_ALLOWED_ACTORS") or "[]")
    require(isinstance(actors, list) and all(isinstance(actor, str) and actor for actor in actors),
            "INVISION_PRODUCTION_ALLOWED_ACTORS must be a JSON array of GitHub logins")
    actors = {actor.lower() for actor in actors}
    require(all(os.environ[key].lower() in actors for key in ("GITHUB_ACTOR", "GITHUB_TRIGGERING_ACTOR")),
            "Manual delivery requires both the original actor and the triggering actor to be allowlisted")


def require_checkout(commit):
    require(re.fullmatch(SHA, commit) and git("rev-parse", "HEAD").decode().strip() == commit,
            "Checkout does not match the requested source commit")


def verify_package(app, repo, commit, work):
    require(os.environ["GITHUB_EVENT_NAME"] == "pull_request",
            "Credential-free package verification is intended for app pull requests")
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
    require(event["pull_request"]["head"]["sha"] == commit, "Expected the exact PR head commit")
    require_checkout(commit)
    version, long_version = app_version(commit, f"applications/{app}")
    first = package(app, commit, work / "package", version, long_version, repo)
    second = package(app, commit, work / "rebuild", version, long_version, repo)
    require(digest(first) == digest(second), "Independent package rebuild changed the archive digest")
    set_output("package-directory", str(first.parent))


def prepare_delivery(app, repo, tag, target, reason, work, test_redelivery=False):
    authorize_delivery(target, test_redelivery)
    require(reason.strip() and reason.isprintable() and len(reason) <= 500,
            "Provide a printable delivery reason of at most 500 characters")
    manifest, _, _ = download_assets(app, repo, tag, work / "release")
    if target == "test" and not test_redelivery:
        require(manifest["sourceCommit"] == os.environ["GITHUB_SHA"], "Test release does not match the push")
    request_id = f"{os.environ['GITHUB_RUN_ID']}-{os.environ['GITHUB_RUN_ATTEMPT']}"
    require(re.fullmatch(r"[1-9][0-9]{0,19}-[1-9][0-9]{0,9}", request_id), "Invalid GitHub run identity")
    requested_by = os.environ["GITHUB_TRIGGERING_ACTOR"]
    require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,62}(?:\[bot\])?", requested_by),
            "Invalid triggering actor login")
    request = {
        **manifest,
        "type": "invision-app-install", "workloadId": DESTINATIONS[target],
        "requestId": request_id, "archive": f"invision-app-releases/{app}/{request_id}.tar",
        "requestedAt": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "requestedBy": requested_by, "reason": reason,
    }
    write_json(work / "request.json", request)


def open_delivery(app, repo, tag, target, work, test_redelivery=False):
    authorize_delivery(target, test_redelivery)
    manifest, archive = validate_assets(app, repo, tag, work / "release")
    request_file = work / "request.json"
    request = json.loads(request_file.read_text(encoding="utf-8"))
    destination = DESTINATIONS[target]
    request_id = request["requestId"]
    branch = f"invision-app-install/{app}/{request_id}"
    title = f"Install {app} {manifest['version']} ({request_id})"
    endpoint = f"repos/{OWNER}/{destination}"
    base = api(f"{endpoint}/git/ref/heads/main")["object"]["sha"]
    base_tree = api(f"{endpoint}/git/commits/{base}")["tree"]["sha"]
    paths = [(f"refresh-requests/{request_id}.json", request_file), (request["archive"], archive)]
    existing = api(f"{endpoint}/git/trees/{base_tree}?recursive=1")
    require(not existing["truncated"], "Cannot verify destination paths against a truncated tree")
    require(not {path for path, _ in paths}.intersection(entry["path"] for entry in existing["tree"]),
            "A delivery path already exists on destination main")
    tree = []
    for path, file in paths:
        blob = api(f"{endpoint}/git/blobs", {
            "encoding": "base64", "content": base64.b64encode(file.read_bytes()).decode("ascii"),
        })
        tree.append({"path": path, "mode": "100644", "type": "blob", "sha": blob["sha"]})
    new_tree = api(f"{endpoint}/git/trees", {"base_tree": base_tree, "tree": tree})["sha"]
    commit = api(f"{endpoint}/git/commits", {"message": title, "tree": new_tree, "parents": [base]})["sha"]
    api(f"{endpoint}/git/refs", {"ref": f"refs/heads/{branch}", "sha": commit})
    print(f"Created {OWNER}/{destination}:{branch} at {commit}", flush=True)
    pull = api(f"{endpoint}/pulls", {
        "base": "main", "head": branch, "title": title,
        "body": (f"Source: {repo}@{manifest['sourceCommit']}\n"
                 f"Release: {tag}\nArchive SHA-256: `{manifest['sha256']}`\n\n"
                 f"Source run: https://github.com/{repo}/actions/runs/{os.environ['GITHUB_RUN_ID']}"),
    })
    print(pull["html_url"])
    set_output("pull-request-url", pull["html_url"])
    if target == "test":
        enable_test_auto_merge(pull, commit)


AUTO_MERGE = """mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
  enablePullRequestAutoMerge(input: {pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid,
                                     mergeMethod: SQUASH}) {
    pullRequest { headRefOid autoMergeRequest { mergeMethod } }
  }
}"""


def enable_test_auto_merge(pull, commit):
    # GitHub checks expectedHeadOid only at enablement; destination rules gate the eventual merge.
    url = pull["html_url"]
    try:
        require(pull["head"]["sha"] == commit, "Delivery PR head differs from the created commit")
        result = json.loads(gh("api", "graphql", "-f", f"query={AUTO_MERGE}",
                               "-f", f"pullRequestId={pull['node_id']}", "-f", f"expectedHeadOid={commit}"))
        queued = result["data"]["enablePullRequestAutoMerge"]["pullRequest"]
        accepted = (queued["headRefOid"] == commit
                    and (queued["autoMergeRequest"] or {}).get("mergeMethod") == "SQUASH")
    except (subprocess.CalledProcessError, KeyError, TypeError, ValueError):
        accepted = False
    require(accepted, f"GitHub did not queue squash auto-merge at {commit}; the delivery PR stays open: {url}")
    print(f"Queued squash auto-merge for {url} at {commit}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("stage", choices=("package", "release", "prepare", "delivery"))
    parser.add_argument("--app", required=True)
    parser.add_argument("--source-commit", default="")
    parser.add_argument("--tag", default="")
    parser.add_argument("--target", choices=DESTINATIONS)
    parser.add_argument("--reason", default="")
    parser.add_argument("--test-redelivery", choices=("true", "false"), default="false")
    args = parser.parse_args()
    repo = source_repository(args.app)
    work = Path(os.environ["RUNNER_TEMP"]) / "invision-app-release"
    if args.stage == "package":
        work.mkdir()
        verify_package(args.app, repo, args.source_commit, work)
        return
    require(os.environ["GITHUB_REF"] == "refs/heads/main", "Release and delivery must run on main")
    if args.stage == "release":
        work.mkdir()
        release_app(args.app, repo, work)
    elif args.stage == "prepare":
        work.mkdir()
        prepare_delivery(args.app, repo, args.tag, args.target, args.reason, work, args.test_redelivery == "true")
    else:
        open_delivery(args.app, repo, args.tag, args.target, work, args.test_redelivery == "true")


if __name__ == "__main__":
    main()
