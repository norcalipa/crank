# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""No telemetry credential is ever tracked in the repository.

Every fake value below is built at run time, so this file never matches its own
scan. No assertion message carries a matched value, only file names.
"""

import re
import subprocess
from pathlib import Path

from django.test import SimpleTestCase

REPO_ROOT = Path(__file__).resolve().parents[2]

_KEY_PATTERNS = (
    # New Relic licence key.
    re.compile(rb"(?<![A-Za-z0-9])[A-Za-z0-9]{36}NRAL(?![A-Za-z0-9])"),
    # OpenObserve ingestion token.
    re.compile(rb"(?<![A-Za-z0-9])o2oi_[A-Za-z0-9_-]{12,}"),
)


def holds_key_literal(data):
    return any(pattern.search(data) is not None for pattern in _KEY_PATTERNS)


def _tracked_files():
    listed = subprocess.run(
        ["git", "ls-files", "-z"], cwd=REPO_ROOT, check=True, capture_output=True
    ).stdout
    return [name for name in listed.decode().split("\0") if name]


class TrackedTelemetryKeyTests(SimpleTestCase):
    def test_no_tracked_file_holds_a_key(self):
        names = _tracked_files()
        self.assertIn("manage.py", names)
        offenders = [
            name
            for name in names
            if (REPO_ROOT / name).is_file()
            and holds_key_literal((REPO_ROOT / name).read_bytes())
        ]
        self.assertEqual(offenders, [], "a telemetry key literal is tracked in these files")

    def test_a_licence_key_is_detected(self):
        fake = "f" * 36 + "NRAL"
        self.assertTrue(holds_key_literal(f"license_key = {fake}\n".encode()))
        self.assertTrue(holds_key_literal(f'KEY="eu01xx{fake[6:]}"'.encode()))
        self.assertFalse(holds_key_literal(fake[1:].encode()))
        self.assertFalse(holds_key_literal(("a" + fake).encode()))

    def test_an_ingestion_token_is_detected(self):
        fake = "o2oi_" + "f" * 24
        self.assertTrue(holds_key_literal(f"OPENOBSERVE_INGEST_TOKEN={fake}\n".encode()))
        self.assertTrue(holds_key_literal(f'"token": "{fake}"'.encode()))
        # Prose naming the prefix is not a token.
        self.assertFalse(holds_key_literal(("o2oi_" + "…").encode()))
        self.assertFalse(holds_key_literal(("a" + fake).encode()))
