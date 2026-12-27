"""Resolve immutable image pins before building and promote a verified pair."""

import json
import os
import re
import subprocess
import sys

REGISTRY = "ghcr.io/justo/spinwatch"
KINDS = ("core", "probe")
IMAGETOOLS = ("docker", "buildx", "imagetools")


def digest(ref):
    result = subprocess.run(
        [*IMAGETOOLS, "inspect", "--format", "{{.Manifest.Digest}}", ref],
        text=True, capture_output=True,
    )
    if result.returncode and result.stderr.strip() == f"ERROR: {ref}: not found":
        return None
    if result.returncode or not re.fullmatch(r"sha256:[0-9a-f]{64}", result.stdout.strip()):
        raise ValueError(f"Cannot resolve {ref}: {result.stderr.strip()}")
    return result.stdout.strip()


def config(ref):
    data = subprocess.check_output([*IMAGETOOLS, "inspect", "--format", "{{json .Image}}", ref])
    return json.loads(data)["config"]


def resolve(sha, base, release="", candidate=False, manual=False):
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("Expected a full commit SHA")
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?", base):
        raise ValueError("Invalid VERSION")
    if release and release != base:
        raise ValueError("Release version does not match VERSION")
    short = sha[:7]
    version = base if release or candidate else f"{base}+{short}"
    pins = {}
    for kind in KINDS:
        repo = f"{REGISTRY}/{kind}"
        pin = None if manual else digest(f"{repo}:sha-{short}")
        pins[kind] = pin
        if pin:
            image = config(f"{repo}@{pin}")
            if image["Labels"].get("org.opencontainers.image.revision") != sha:
                raise ValueError(f"{repo}:sha-{short} belongs to another commit")
            if kind == "core":
                env = dict(item.split("=", 1) for item in image["Env"])
                embedded = env.get("SPINWATCH_VERSION")
                # A normal dev dispatch can reuse an already versioned release.
                if not release and not candidate and embedded == base:
                    version = base
                if embedded != version or env.get("SPINWATCH_COMMIT") != short:
                    raise ValueError(f"Core sha-{short} reports {embedded}, expected {version}. "
                                     "Use a new commit to preserve the existing pin.")
        if release:
            existing = digest(f"{repo}:{release}")
            if existing and existing != pin:
                raise ValueError(f"{repo}:{release} already points to another image")
    return pins, version


def promote(sha, version, pins, release="", dev=False):
    tags = []
    if release:
        if version != release:
            raise ValueError("Cannot promote a different embedded version")
        tags.append(release)
        if "-" not in release:
            tags.append("latest")
    if dev:
        tags.append("dev")

    # A failed pull or boot of either image must leave all moving tags alone.
    for kind in KINDS:
        ref = f"{REGISTRY}/{kind}@{pins[kind]}"
        subprocess.run(["docker", "pull", ref], check=True)
        subprocess.run(["scripts/boot-check.sh", kind, ref, version, sha[:7]], check=True)

    for kind in KINDS:
        repo = f"{REGISTRY}/{kind}"
        ref = f"{repo}@{pins[kind]}"
        if tags:
            flags = [arg for tag in tags for arg in ("-t", f"{repo}:{tag}")]
            subprocess.run([*IMAGETOOLS, "create", "--prefer-index=false", *flags, ref], check=True)
            for tag in tags:
                if digest(f"{repo}:{tag}") != pins[kind]:
                    raise ValueError(f"{repo}:{tag} does not match the tested digest")
        print(f"- `{ref}` — " + ", ".join([f"sha-{sha[:7]}", *tags]))


def main():
    if sys.argv[1] == "recheck":
        ref = f"{REGISTRY}/{sys.argv[2]}:sha-{os.environ['SHORT']}"
        print(f"pin={digest(ref) or ''}")
        return
    mode = os.environ["MODE"]
    release = os.environ.get("RELEASE_VERSION", "")
    candidate = os.environ.get("CANDIDATE") == "true"
    if mode not in ("check", "verify", "dev", "release-check", "release"):
        raise ValueError("Unknown image workflow mode")
    if release and mode not in ("release-check", "release"):
        raise ValueError("Only the release workflow may publish version tags")
    if mode.startswith("release") and not os.environ["GITHUB_WORKFLOW_REF"].split("@")[0].endswith("/.github/workflows/release.yml"):
        raise ValueError("Release tags require the release workflow")
    sha = os.environ["REVISION"]
    base = os.environ["BASE_VERSION"]
    pins, version = resolve(sha, base, release, candidate, mode == "check")
    if sys.argv[1] == "plan":
        if mode == "verify" and not all(pins.values()):
            raise ValueError("Both SHA tags must exist to verify a published pair")
        print(f"version={version}")
        for kind, pin in pins.items():
            print(f"{kind}={pin or ''}")
    elif sys.argv[1] == "promote" and mode in ("dev", "release"):
        if not all(pins.values()) or version != os.environ["PLANNED_VERSION"]:
            raise ValueError("Missing image or version changed since preflight")
        for kind, pin in pins.items():
            original = os.environ[kind.upper() + "_PIN"]
            if original and original != pin:
                raise ValueError(f"{kind} pin changed since preflight")
        promote(sha, version, pins, release, os.environ["MOVE_DEV"] == "true")
    else:
        raise ValueError("Invalid image operation")


if __name__ == "__main__":
    try:
        main()
    except ValueError as error:
        sys.exit(f"::error::{error}")
