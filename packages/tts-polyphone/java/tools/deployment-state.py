#!/usr/bin/env python3
"""Print the state of one Central Portal deployment.

Usage: deployment-state.py <deploymentId>
Env:   MAVEN_CENTRAL_USERNAME, MAVEN_CENTRAL_PASSWORD
Prints: VALIDATED | PUBLISHED | PUBLISHING | FAILED | NOT_FOUND
"""
from __future__ import annotations

import base64
import json
import os
import sys
import urllib.request

API = "https://central.sonatype.com/api/v1/publisher/deployments"


def main() -> int:
    if len(sys.argv) < 2:
        print("usage: deployment-state.py <deploymentId>", file=sys.stderr)
        return 2
    dep_id = sys.argv[1]

    user = os.environ["MAVEN_CENTRAL_USERNAME"]
    password = os.environ["MAVEN_CENTRAL_PASSWORD"]
    token = base64.b64encode(f"{user}:{password}".encode()).decode()

    req = urllib.request.Request(API)
    req.add_header("Authorization", f"Basic {token}")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            data = json.loads(r.read().decode())
    except Exception as e:  # noqa: BLE001 - surface as a state so the loop can react
        print(f"NOT_FOUND ({e})")
        return 0

    for dep in data.get("deployments", []):
        if dep.get("deploymentId") == dep_id:
            state = dep.get("deploymentState", "UNKNOWN")
            # A concurrent run may already be publishing the same coordinate
            # (tag push + manual dispatch). Treat that as success, not failure.
            errors = []
            for comp in dep.get("deploymentComponents") or []:
                errors.extend(comp.get("errors") or [])
            if state == "FAILED" and any("currently being published" in e for e in errors):
                print("CONCURRENT")
                return 0
            print(state)
            return 0
    print("NOT_FOUND")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
