import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

import release
import yaml


APP = "xicommunity"
REPO = "frasermolyneux/invision-xtremeidiots"
COMMIT = "a" * 40


class WorkflowSecretTests(unittest.TestCase):
    def test_environment_secret_is_declared_and_forwarded_through_both_calls(self):
        workflows = Path(__file__).resolve().parent.parent / ".github" / "workflows"

        def load(name):
            return yaml.safe_load((workflows / name).read_text(encoding="utf-8"))

        release_workflow = load("invision-app-release.yml")
        promote_workflow = load("invision-app-promote.yml")
        name = "FORUM_RELEASE_APP_PEM"
        for workflow in (release_workflow, promote_workflow):
            self.assertTrue(workflow[True]["workflow_call"]["secrets"][name]["required"])
        deliver = release_workflow["jobs"]["deliver"]
        self.assertEqual(deliver["secrets"][name], "${{ secrets.FORUM_RELEASE_APP_PEM }}")
        job = promote_workflow["jobs"]["deliver"]
        self.assertEqual(job["environment"], "forum-release")
        token = next(step for step in job["steps"] if step.get("id") == "token")
        self.assertEqual(token["with"]["private-key"], "${{ secrets.FORUM_RELEASE_APP_PEM }}")

    def test_explicit_redelivery_routes_only_to_test(self):
        workflows = Path(__file__).resolve().parent.parent / ".github" / "workflows"
        workflow = yaml.safe_load((workflows / "invision-app-promote.yml").read_text(encoding="utf-8"))
        flag = workflow[True]["workflow_call"]["inputs"]["test-redelivery"]
        self.assertEqual((flag["type"], flag["default"]), ("boolean", False))
        steps = workflow["jobs"]["deliver"]["steps"]
        prepare = next(step for step in steps if step.get("name") == "Authorize request and verify published assets")
        delivery = next(step for step in steps if step.get("id") == "delivery")
        token = next(step for step in steps if step.get("id") == "token")
        self.assertEqual(prepare["with"]["target"], delivery["with"]["target"])
        for step in (prepare, delivery):
            self.assertEqual(step["with"]["test-redelivery"], "${{ inputs.test-redelivery }}")
            self.assertIn("!inputs.test-redelivery", step["with"]["target"])
        self.assertIn("!inputs.test-redelivery", token["with"]["repositories"])


class PackageTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.directory = Path(scratch.name)
        self.repo = self.directory / "source"
        self.repo.mkdir()
        self.git("init", "--quiet")
        self.git("config", "core.autocrlf", "false")
        self.app = self.repo / "applications" / APP
        (self.app / "dev").mkdir(parents=True)
        (self.app / "data").mkdir()
        release.write_json(self.app / "data" / "application.json", {"app_directory": APP})
        self.versions = self.app / "data" / "versions.json"
        release.write_json(self.versions, {"9": "1.0.0", "10": "1.0.1"})
        (self.app / "Application.php").write_bytes(b"tracked\r\n")
        (self.app / "dev" / "only.json").touch()
        self.before = self.commit()
        replace_git = patch.object(release, "git", side_effect=self.git)
        replace_git.start()
        self.addCleanup(replace_git.stop)

    def git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.repo), *args])

    def commit(self):
        self.git("add", "--all")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.com",
                 "commit", "--quiet", "--allow-empty", "-m", "Fixture")
        return self.git("rev-parse", "HEAD").decode().strip()

    def test_packages_exact_tracked_app_bytes_deterministically(self):
        for folder in ("first", "second"):
            archive = release.package(APP, self.before, self.directory / folder, "1.0.1", "10", REPO)
            self.assertEqual(archive.name, "xicommunity-10.tar")
            with tarfile.open(archive) as tar:
                self.assertEqual(tar.getnames(), ["Application.php", "data/application.json", "data/versions.json"])
                self.assertEqual(tar.extractfile("Application.php").read(), b"tracked\r\n")
                self.assertTrue(all(member.mtime == member.uid == member.gid == 0 for member in tar))
            (self.app / "Application.php").write_bytes(b"uncommitted")
            (self.app / "untracked.txt").touch()
        self.assertEqual((self.directory / "first" / archive.name).read_bytes(), archive.read_bytes())
        manifest, _ = release.validate_assets(APP, REPO, "v1.0.1", archive.parent)
        self.assertEqual(manifest["sourceCommit"], self.before)
        archive.write_bytes(b"corrupt")
        with self.assertRaisesRegex(ValueError, "digest"):
            release.validate_assets(APP, REPO, "v1.0.1", archive.parent)

    def test_only_monotonic_bumps_publish(self):
        root = f"applications/{APP}"
        same = self.commit()
        self.assertIsNone(release.version_change(self.before, same, root))
        release.write_json(self.versions, {"11": "1.0.1"})
        wrong = self.commit()
        with self.assertRaisesRegex(ValueError, "Both Invision versions"):
            release.version_change(same, wrong, root)
        release.write_json(self.versions, {"11": "1.0.2"})
        self.assertEqual(release.version_change(same, self.commit(), root), (10, "1.0.2", "11"))

    def test_package_rejects_nonportable_paths(self):
        (self.app / "data" / "unsafe name").touch()
        with self.assertRaisesRegex(ValueError, "Unsupported archive entry"):
            release.package(APP, self.commit(), self.directory / "bad", "1.0.1", "10", REPO)

    def test_package_rejects_stale_upgrade_id_or_name(self):
        upgrade = self.app / "setup" / "upg_10"
        upgrade.mkdir(parents=True)
        for metadata in ({"id": 9, "name": "1.0.1"}, {"id": 10, "name": "1.0.0"}):
            release.write_json(upgrade / "data.json", metadata)
            with self.assertRaisesRegex(ValueError, "Upgrade metadata does not match data/versions.json"):
                release.package(APP, self.commit(), self.directory / "package", "1.0.1", "10", REPO)

    def test_publishing_requires_payloads_enabled_by_upgrade_metadata(self):
        upgrade = self.app / "setup" / "upg_11"
        upgrade.mkdir(parents=True)
        release.write_json(upgrade / "data.json", {"id": 11, "name": "1.0.2", "steps": {"lang": True}})
        current = self.app / "setup" / "upg_12"
        current.mkdir()
        release.write_json(current / "data.json", {"id": 12, "name": "1.0.3", "steps": {"widgets": True}})
        historical = self.app / "setup" / "upg_10"
        historical.mkdir()
        release.write_json(historical / "data.json", {"id": 10, "name": "1.0.1", "steps": {"lang": True}})
        release.write_json(self.versions, {"10": "1.0.1", "11": "1.0.2", "12": "1.0.3"})
        commit = self.commit()
        release.package(APP, commit, self.directory / "pr-package", "1.0.3", "12", REPO)
        for folder, step in ((upgrade, "lang"), (current, "widgets")):
            with self.assertRaisesRegex(ValueError, rf"setup/{folder.name}/{step}\.json"):
                release.package(APP, commit, self.directory / "release", "1.0.3", "12", REPO,
                                previous_long_version=10)
            release.write_json(folder / f"{step}.json", {"fixture": "payload"})
            commit = self.commit()
        release.package(APP, commit, self.directory / "release", "1.0.3", "12", REPO,
                        previous_long_version=10)

    def test_release_refuses_existing_tag_on_different_commit(self):
        release.write_json(self.versions, {"11": "1.0.2"})
        commit = self.commit()
        self.git("tag", "v1.0.2", self.before)
        event = self.directory / "event.json"
        release.write_json(event, {"before": self.before})
        work = self.directory / "work"
        work.mkdir()
        with patch.dict(os.environ, {"GITHUB_EVENT_NAME": "push", "GITHUB_SHA": commit,
                                     "GITHUB_EVENT_PATH": str(event)}):
            with patch.object(release, "gh") as gh:
                with self.assertRaisesRegex(ValueError, "tag resolves to another commit"):
                    release.release_app(APP, REPO, work)
                gh.assert_not_called()


class DeliveryTests(unittest.TestCase):
    def test_production_allowlist_requires_original_and_rerun_actor(self):
        environment = {
            "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_ACTOR": "FraserMolyneux",
            "GITHUB_TRIGGERING_ACTOR": "not-allowed", "INVISION_PRODUCTION_ALLOWED_ACTORS": '["frasermolyneux"]',
        }
        with patch.dict(os.environ, environment, clear=True):
            with self.assertRaisesRegex(ValueError, "both"):
                release.authorize_delivery("production")
            os.environ["GITHUB_TRIGGERING_ACTOR"] = "frasermolyneux"
            release.authorize_delivery("production")
            del os.environ["INVISION_PRODUCTION_ALLOWED_ACTORS"]
            with self.assertRaises(ValueError):
                release.authorize_delivery("production")

    def test_manual_test_delivery_requires_explicit_flag_and_both_allowlisted_actors(self):
        env = {"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_ACTOR": "owner",
               "GITHUB_TRIGGERING_ACTOR": "other", "INVISION_PRODUCTION_ALLOWED_ACTORS": '["owner"]'}
        with patch.dict(os.environ, env, clear=True):
            with self.assertRaisesRegex(ValueError, "explicit"):
                release.authorize_delivery("test")
            with self.assertRaisesRegex(ValueError, "both"):
                release.authorize_delivery("test", True)
            os.environ["GITHUB_TRIGGERING_ACTOR"] = "owner"
            release.authorize_delivery("test", True)
            with self.assertRaisesRegex(ValueError, "explicit"):
                release.authorize_delivery("production", True)
            os.environ["GITHUB_EVENT_NAME"] = "push"
            with self.assertRaisesRegex(ValueError, "explicit"):
                release.authorize_delivery("test", True)
            release.authorize_delivery("test")

    def deliver(self, target, work, auto_merge=None, *, app=APP, repo=REPO, redelivery=False, run_id="123"):
        archive = work / f"{app}-10.tar"
        archive.write_bytes(b"released bytes\r\n")
        manifest = {
            "schemaVersion": 1, "app": app, "version": "1.0.1", "longVersion": 10,
            "sha256": release.digest(archive), "sourceRepository": repo, "sourceCommit": COMMIT,
            "releaseTag": "v1.0.1",
        }
        environment = {
            "GITHUB_EVENT_NAME": "push" if target == "test" and not redelivery else "workflow_dispatch",
            "GITHUB_SHA": "b" * 40 if redelivery else COMMIT, "GITHUB_RUN_ID": run_id, "GITHUB_RUN_ATTEMPT": "2",
            "GITHUB_ACTOR": "owner", "GITHUB_TRIGGERING_ACTOR": "owner",
            "INVISION_PRODUCTION_ALLOWED_ACTORS": '["owner"]', "GITHUB_OUTPUT": str(work / "output"),
        }
        head = "c" * 40
        url = f"https://github.com/frasermolyneux/{release.DESTINATIONS[target]}/pull/42"
        responses = [{"object": {"sha": "base"}}, {"tree": {"sha": "old-tree"}},
                     {"truncated": False, "tree": []}, {"sha": "json"}, {"sha": "tar"},
                     {"sha": "new-tree"}, {"sha": head}, {},
                     {"html_url": url, "node_id": "PR_node", "head": {"sha": head}}]
        with (patch.dict(os.environ, environment, clear=True),
              patch.object(release, "download_assets", return_value=(manifest, archive, False)),
              patch.object(release, "validate_assets", return_value=(manifest, archive)),
              patch.object(release, "api", side_effect=responses) as api,
              patch.object(release, "gh", side_effect=[auto_merge]) as gh):
            release.prepare_delivery(app, repo, "v1.0.1", target, "Automatic", work, redelivery)
            try:
                release.open_delivery(app, repo, "v1.0.1", target, work, redelivery)
            finally:
                self.assertIn(url, (work / "output").read_text())
        return api, gh, manifest, archive, head

    def test_manual_redelivery_uses_original_source_and_new_test_request_for_each_app(self):
        accepted = json.dumps({"data": {"enablePullRequestAutoMerge": {"pullRequest": {
            "headRefOid": "c" * 40, "autoMergeRequest": {"mergeMethod": "SQUASH"}}}}}).encode()
        for app, repository in release.APPS.items():
            with self.subTest(app=app), tempfile.TemporaryDirectory() as directory:
                work = Path(directory)
                repo = f"frasermolyneux/{repository}"
                api, _, manifest, archive, _ = self.deliver(
                    "test", work, accepted, app=app, repo=repo, redelivery=True)
                calls = [call.args for call in api.call_args_list]
                self.assertTrue(all(path.startswith("repos/frasermolyneux/xi-forums-test/") for path, *_ in calls))
                request = json.loads(base64.b64decode(calls[3][1]["content"]))
                self.assertEqual(request["sourceCommit"], COMMIT)
                self.assertEqual(request["requestId"], "123-2")
                self.assertEqual(request["archive"], f"invision-app-releases/{app}/123-2.tar")
                self.assertEqual(base64.b64decode(calls[4][1]["content"]), archive.read_bytes())
                self.assertIn(f"{repo}@{manifest['sourceCommit']}", calls[8][1]["body"])

    def test_separate_redelivery_dispatches_create_distinct_requests(self):
        accepted = json.dumps({"data": {"enablePullRequestAutoMerge": {"pullRequest": {
            "headRefOid": "c" * 40, "autoMergeRequest": {"mergeMethod": "SQUASH"}}}}}).encode()
        requests = []
        for run_id in ("123", "124"):
            with tempfile.TemporaryDirectory() as directory:
                api, _, _, _, _ = self.deliver("test", Path(directory), accepted,
                                                redelivery=True, run_id=run_id)
                requests.append(json.loads(base64.b64decode(api.call_args_list[3].args[1]["content"])))
        self.assertEqual([request["requestId"] for request in requests], ["123-2", "124-2"])
        self.assertNotEqual(requests[0]["archive"], requests[1]["archive"])
        self.assertEqual(requests[0]["sourceCommit"], requests[1]["sourceCommit"])

    def test_existing_request_identity_is_rejected_without_writing(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            archive = work / "xicommunity-10.tar"
            archive.write_bytes(b"published archive")
            manifest = {
                "schemaVersion": 1, "app": APP, "version": "1.0.1", "longVersion": 10,
                "sha256": release.digest(archive), "sourceRepository": REPO, "sourceCommit": COMMIT,
                "releaseTag": "v1.0.1",
            }
            environment = {
                "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_SHA": "b" * 40,
                "GITHUB_RUN_ID": "123", "GITHUB_RUN_ATTEMPT": "2",
                "GITHUB_ACTOR": "owner", "GITHUB_TRIGGERING_ACTOR": "owner",
                "INVISION_PRODUCTION_ALLOWED_ACTORS": '["owner"]',
            }
            responses = [
                {"object": {"sha": "base"}}, {"tree": {"sha": "base-tree"}},
                {"truncated": False, "tree": [{"path": "refresh-requests/123-2.json"}]},
            ]
            with (patch.dict(os.environ, environment, clear=True),
                  patch.object(release, "download_assets", return_value=(manifest, archive, False)),
                  patch.object(release, "validate_assets", return_value=(manifest, archive)),
                  patch.object(release, "api", side_effect=responses) as api):
                release.prepare_delivery(APP, REPO, "v1.0.1", "test", "Retry", work, True)
                with self.assertRaisesRegex(ValueError, "delivery path already exists"):
                    release.open_delivery(APP, REPO, "v1.0.1", "test", work, True)
                self.assertEqual(api.call_count, 3)

    def test_push_delivery_still_requires_matching_source(self):
        with tempfile.TemporaryDirectory() as directory:
            manifest = {"sourceCommit": COMMIT}
            env = {"GITHUB_EVENT_NAME": "push", "GITHUB_SHA": "b" * 40}
            with (patch.dict(os.environ, env, clear=True),
                  patch.object(release, "download_assets", return_value=(manifest, None, False))):
                with self.assertRaisesRegex(ValueError, "does not match the push"):
                    release.prepare_delivery(APP, REPO, "v1.0.1", "test", "reason", Path(directory))

    def test_download_rejects_mismatched_release_identity_and_archive(self):
        for app, repository in release.APPS.items():
            for failure in (None, "tag", "digest", "draft", "prerelease"):
                with self.subTest(app=app, failure=failure), tempfile.TemporaryDirectory() as directory:
                    repo = f"frasermolyneux/{repository}"
                    metadata = {"isDraft": failure == "draft", "isPrerelease": failure == "prerelease",
                                "assets": [{"name": "manifest.json"}, {"name": f"{app}-10.tar"}],
                                "targetCommitish": COMMIT}
                    content = b"published archive"
                    manifest = {"schemaVersion": 1, "app": app, "version": "1.0.1", "longVersion": 10,
                                "sha256": "0" * 64 if failure == "digest" else hashlib.sha256(content).hexdigest(),
                                "sourceRepository": repo, "sourceCommit": COMMIT, "releaseTag": "v1.0.1"}

                    def fake_gh(*args):
                        if args[:2] == ("release", "view"):
                            return json.dumps(metadata).encode()
                        target = Path(args[args.index("--dir") + 1])
                        name = args[args.index("--pattern") + 1]
                        if name == "manifest.json":
                            release.write_json(target / name, manifest)
                        else:
                            (target / name).write_bytes(content)
                        return b""

                    ref = {"object": {"type": "commit", "sha": "b" * 40 if failure == "tag" else COMMIT}}
                    with patch.object(release, "gh", side_effect=fake_gh), patch.object(release, "api", return_value=ref):
                        if failure:
                            with self.assertRaises(ValueError):
                                release.download_assets(app, repo, "v1.0.1", Path(directory) / "release")
                        else:
                            actual, archive, draft = release.download_assets(
                                app, repo, "v1.0.1", Path(directory) / "release")
                            self.assertEqual(actual, manifest)
                            self.assertEqual(archive.read_bytes(), content)
                            self.assertFalse(draft)

    def test_test_delivery_queues_squash_auto_merge_at_created_head(self):
        with tempfile.TemporaryDirectory() as directory:
            head = "c" * 40
            accepted = json.dumps({"data": {"enablePullRequestAutoMerge": {"pullRequest": {
                "headRefOid": head, "autoMergeRequest": {"mergeMethod": "SQUASH"}}}}}).encode()
            _, gh, _, _, _ = self.deliver("test", Path(directory), accepted)
            args = gh.call_args.args
            self.assertEqual(args[:2], ("api", "graphql"))
            self.assertIn("expectedHeadOid: $expectedHeadOid", args[3])
            self.assertIn("mergeMethod: SQUASH", args[3])
            self.assertEqual(args[4:], ("-f", "pullRequestId=PR_node", "-f", f"expectedHeadOid={head}"))

    def test_refused_test_auto_merge_fails_with_open_pr_link(self):
        refusal = subprocess.CalledProcessError(1, ["gh"])
        for response in (refusal, json.dumps({"data": {"enablePullRequestAutoMerge": {"pullRequest": {
                "headRefOid": "d" * 40, "autoMergeRequest": {"mergeMethod": "SQUASH"}}}}}).encode()):
            with tempfile.TemporaryDirectory() as directory:
                with self.assertRaisesRegex(ValueError, r"stays open: .*xi-forums-test/pull/42"):
                    self.deliver("test", Path(directory), response)

    def test_production_delivery_never_requests_auto_merge(self):
        with tempfile.TemporaryDirectory() as directory:
            api, gh, _, _, _ = self.deliver("production", Path(directory))
            gh.assert_not_called()
            self.assertTrue(all(call.args[0].startswith("repos/frasermolyneux/xi-forums/")
                                for call in api.call_args_list))

    def test_delivery_creates_one_commit_with_only_request_and_exact_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            accepted = json.dumps({"data": {"enablePullRequestAutoMerge": {"pullRequest": {
                "headRefOid": "c" * 40, "autoMergeRequest": {"mergeMethod": "SQUASH"}}}}}).encode()
            api, _, manifest, archive, head = self.deliver("test", work, accepted)
            calls = [call.args for call in api.call_args_list]
            self.assertTrue(all(path.startswith("repos/frasermolyneux/xi-forums-test/") for path, *_ in calls))
            request = json.loads(base64.b64decode(calls[3][1]["content"]))
            self.assertEqual(set(request), set(manifest) | {
                "type", "workloadId", "requestId", "archive", "requestedAt", "requestedBy", "reason",
            })
            self.assertEqual(request["type"], "invision-app-install")
            self.assertEqual(request["workloadId"], "xi-forums-test")
            self.assertEqual(request["requestId"], "123-2")
            self.assertEqual(base64.b64decode(calls[4][1]["content"]), archive.read_bytes())
            self.assertEqual([entry["path"] for entry in calls[5][1]["tree"]],
                             ["refresh-requests/123-2.json", "invision-app-releases/xicommunity/123-2.tar"])
            self.assertEqual(calls[6][1]["parents"], ["base"])
            self.assertEqual(calls[7][1]["sha"], head)
            self.assertEqual(calls[8][1]["base"], "main")


if __name__ == "__main__":
    unittest.main()
