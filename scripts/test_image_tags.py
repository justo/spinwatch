import os
import subprocess
import unittest
from unittest.mock import patch

import image_tags as images

SHA = "abcdef0" + "1" * 33
BASE = "1.2.3"
PINS = {"core": "sha256:" + "a" * 64, "probe": "sha256:" + "b" * 64}


class ImageTags(unittest.TestCase):
    def setUp(self):
        self.tags = {}
        self.booted = []
        self.embedded = BASE
        self.revision = SHA
        self.commands = []
        for target, replacement in (
            ("image_tags.digest", self.tags.get),
            ("image_tags.config", self.config),
            ("image_tags.subprocess.run", self.run_command),
        ):
            mock = patch(target, replacement)
            mock.start()
            self.addCleanup(mock.stop)

    def config(self, ref):
        self.assertIn("@sha256:", ref)
        return {
            "Labels": {"org.opencontainers.image.revision": self.revision},
            "Env": [f"SPINWATCH_VERSION={self.embedded}", f"SPINWATCH_COMMIT={SHA[:7]}"],
        }

    def run_command(self, cmd, check):
        self.assertTrue(check)
        self.commands.append(cmd)
        if cmd[0] == "scripts/boot-check.sh":
            self.assertEqual(cmd[2], f"{images.REGISTRY}/{cmd[1]}@{PINS[cmd[1]]}")
            self.assertEqual(cmd[3:], [self.embedded, SHA[:7]])
            self.booted.append(cmd[1])
        elif cmd[:2] == ["docker", "pull"]:
            self.assertIn("@sha256:", cmd[2])
        else:
            self.assertEqual(cmd[:5], [*images.IMAGETOOLS, "create", "--prefer-index=false"])
            self.assertEqual(self.booted[-2:], ["core", "probe"])
            repo, pin = cmd[-1].split("@")
            for flag, ref in zip(cmd[5:-1:2], cmd[6:-1:2]):
                self.assertEqual(flag, "-t")
                self.assertTrue(ref.startswith(repo + ":"))
                self.tags[ref] = pin

    def publish(self, release="", dev=False, candidate=False, base=BASE):
        pins, version = images.resolve(SHA, base, release, candidate)
        for kind, pin in pins.items():
            if not pin:
                self.tags[f"{images.REGISTRY}/{kind}:sha-{SHA[:7]}"] = PINS[kind]
                self.embedded = version
        pins, version = images.resolve(SHA, base, release, candidate)
        images.promote(SHA, version, pins, release, dev)

    def assert_tags(self, *tags):
        self.assertEqual(self.tags, {
            f"{images.REGISTRY}/{kind}:{tag}": pin
            for kind, pin in PINS.items() for tag in (f"sha-{SHA[:7]}", *tags)
        })

    def test_candidate_then_stable(self):
        self.publish(dev=True, candidate=True)
        self.assert_tags("dev")
        self.publish(release=BASE)
        self.assert_tags("dev", BASE, "latest")

    def test_stable_then_dev_reuses_exact_version(self):
        self.publish(release=BASE)
        self.assert_tags(BASE, "latest")
        self.publish(dev=True)
        self.assert_tags(BASE, "latest", "dev")
        self.assertEqual(self.embedded, BASE)

    def test_sha_only_and_unversioned_release(self):
        self.publish()
        self.assert_tags()
        self.assertEqual(self.embedded, BASE + "+" + SHA[:7])
        self.publish(dev=True)
        self.assert_tags("dev")
        with self.assertRaisesRegex(ValueError, "preserve the existing pin"):
            self.publish(release=BASE)
        self.assert_tags("dev")

    def test_prerelease_can_move_dev_without_latest(self):
        self.publish(release="1.2.3-rc.1", base="1.2.3-rc.1", dev=True)
        self.assert_tags("1.2.3-rc.1", "dev")

    def test_conflicting_version_or_commit_fails_closed(self):
        self.publish(candidate=True)
        self.revision = SHA[:7] + "2" * 33
        with self.assertRaisesRegex(ValueError, "another commit"):
            self.publish(dev=True)
        self.revision = SHA
        self.tags[f"{images.REGISTRY}/probe:{BASE}"] = "different"
        with self.assertRaisesRegex(ValueError, "another image"):
            self.publish(release=BASE)
        self.assertFalse(any("create" in cmd for cmd in self.commands))

    def test_failed_second_boot_moves_no_tag(self):
        with patch("image_tags.subprocess.run", side_effect=[None, None, None, subprocess.CalledProcessError(1, "boot")]):
            with self.assertRaises(subprocess.CalledProcessError):
                self.publish(release=BASE, dev=True)
        self.assert_tags()

    def test_dev_workflow_cannot_request_release_tags(self):
        with patch.dict(os.environ, MODE="dev", RELEASE_VERSION=BASE):
            with self.assertRaisesRegex(ValueError, "Only the release"):
                images.main()
        with patch.dict(os.environ, MODE="release", GITHUB_WORKFLOW_REF="repo/.github/workflows/dev-image.yml@main"):
            with self.assertRaisesRegex(ValueError, "require the release workflow"):
                images.main()


class RegistryLookup(unittest.TestCase):
    def test_only_a_missing_manifest_allows_a_new_pin(self):
        ref = "example/core:sha-abcdef0"
        result = subprocess.CompletedProcess([], 1, "", f"ERROR: {ref}: not found\n")
        with patch("image_tags.subprocess.run", return_value=result):
            self.assertIsNone(images.digest(ref))
            result.stderr = "ERROR: access denied"
            with self.assertRaisesRegex(ValueError, "access denied"):
                images.digest(ref)
