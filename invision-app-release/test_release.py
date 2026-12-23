import base64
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
            return yaml.load((workflows / name).read_text(encoding="utf-8"), Loader=yaml.BaseLoader)

        release_workflow = load("invision-app-release.yml")
        promote_workflow = load("invision-app-promote.yml")
        name = "FORUM_RELEASE_APP_PEM"
        for workflow in (release_workflow, promote_workflow):
            self.assertEqual(workflow["on"]["workflow_call"]["secrets"][name]["required"], "true")
        deliver = release_workflow["jobs"]["deliver"]
        self.assertEqual(deliver["secrets"][name], "${{ secrets.FORUM_RELEASE_APP_PEM }}")
        job = promote_workflow["jobs"]["deliver"]
        self.assertEqual(job["environment"], "forum-release")
        token = next(step for step in job["steps"] if step.get("id") == "token")
        self.assertEqual(token["with"]["private-key"], "${{ secrets.FORUM_RELEASE_APP_PEM }}")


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

    def deliver(self, target, work, auto_merge=None):
        archive = work / "xicommunity-10.tar"
        archive.write_bytes(b"released bytes\r\n")
        manifest = {
            "schemaVersion": 1, "app": APP, "version": "1.0.1", "longVersion": 10,
            "sha256": release.digest(archive), "sourceRepository": REPO, "sourceCommit": COMMIT,
            "releaseTag": "v1.0.1",
        }
        environment = {
            "GITHUB_EVENT_NAME": "push" if target == "test" else "workflow_dispatch",
            "GITHUB_SHA": COMMIT, "GITHUB_RUN_ID": "123", "GITHUB_RUN_ATTEMPT": "2",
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
            release.prepare_delivery(APP, REPO, "v1.0.1", target, "Automatic", work)
            try:
                release.open_delivery(APP, REPO, "v1.0.1", target, work)
            finally:
                self.assertIn(url, (work / "output").read_text())
        return api, gh, manifest, archive, head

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
