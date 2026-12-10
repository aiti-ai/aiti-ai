#!/usr/bin/env python3
"""Assemble a Maven Central publishing bundle without maven-deploy-plugin.

Why: deploying to a file:// repository makes maven-resolver drop
`_remote.repositories*` and `maven-metadata-local.xml` into the staging tree.
Central rejects such a bundle with "content that does NOT have a .pom file",
because those files sit in the artifactId directory with no .pom beside them.
Building the tree ourselves keeps it to exactly the published artifacts.

Input : target/*.jar, target/*-sources.jar, target/*-javadoc.jar, pom.xml, *.asc
Output: target/central-publishing/central-bundle.zip
"""
from __future__ import annotations

import hashlib
import pathlib
import re
import sys
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
TARGET = ROOT / "target"


def pom_version() -> str:
    text = (ROOT / "pom.xml").read_text(encoding="utf-8")
    m = re.search(r"<version>([^<]+)</version>", text)
    if not m:
        sys.exit("cannot read <version> from pom.xml")
    return m.group(1)


def main() -> int:
    version = pom_version()
    artifact = "tts-polyphone"
    group_path = "pw/aiti"

    staging = TARGET / "central-staging" / group_path / artifact / version
    if staging.exists():
        for p in sorted(staging.rglob("*"), reverse=True):
            p.unlink() if p.is_file() else None
        staging = staging  # keep dir
    staging.mkdir(parents=True, exist_ok=True)

    # artifact name -> source path
    wanted = {
        f"{artifact}-{version}.pom": ROOT / "pom.xml",
        f"{artifact}-{version}.jar": TARGET / f"{artifact}-{version}.jar",
        f"{artifact}-{version}-sources.jar": TARGET / f"{artifact}-{version}-sources.jar",
        f"{artifact}-{version}-javadoc.jar": TARGET / f"{artifact}-{version}-javadoc.jar",
    }
    missing = [n for n, p in wanted.items() if not p.is_file()]
    if missing:
        sys.exit(f"missing artifacts in target/: {', '.join(missing)} (run mvn package first)")

    for name, src in wanted.items():
        dst = staging / name
        dst.write_bytes(src.read_bytes())
        # signature produced by maven-gpg-plugin (pom is signed as
        # target/<artifact>-<version>.pom.asc, not pom.xml.asc)
        asc = src.with_name(src.name + ".asc")
        if name.endswith(".pom") and not asc.is_file():
            asc = TARGET / f"{artifact}-{version}.pom.asc"
        if asc.is_file():
            (staging / (name + ".asc")).write_bytes(asc.read_bytes())
        else:
            print(f"warning: no signature for {name} ({asc})", file=sys.stderr)

    # checksums Central verifies (sha1/md5 + sha256/sha512 like the plugin writes)
    algos = {"md5": hashlib.md5, "sha1": hashlib.sha1, "sha256": hashlib.sha256, "sha512": hashlib.sha512}
    for f in sorted(staging.iterdir()):
        if not f.is_file() or f.name.endswith(tuple("." + a for a in algos)):
            continue
        data = f.read_bytes()
        for suffix, fn in algos.items():
            (staging / f"{f.name}.{suffix}").write_text(fn(data).hexdigest(), encoding="utf-8")

    bundle_dir = TARGET / "central-publishing"
    bundle_dir.mkdir(parents=True, exist_ok=True)
    bundle = bundle_dir / "central-bundle.zip"
    if bundle.exists():
        bundle.unlink()

    with zipfile.ZipFile(bundle, "w", zipfile.ZIP_DEFLATED) as zf:
        for f in sorted(staging.rglob("*")):
            if f.is_file():
                zf.write(f, f.relative_to(TARGET / "central-staging").as_posix())

    entries = len(zipfile.ZipFile(bundle).namelist())
    print(f"bundle: {bundle} ({bundle.stat().st_size} bytes, {entries} entries, version {version})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
