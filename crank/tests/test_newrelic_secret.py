# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""The New Relic licence key is never in the repository or the image.

It reaches the agent only through ``NEW_RELIC_LICENSE_KEY``. Every key below is
fake and built at run time. No assertion message carries a matched value.
"""

import os
import re
import runpy
import subprocess
import sys
from pathlib import Path
from unittest.mock import patch

from django.test import SimpleTestCase

REPO_ROOT = Path(__file__).resolve().parents[2]
FAKE_KEY = "f" * 36 + "NRAL"

_KEY_LITERAL = re.compile(rb"(?<![A-Za-z0-9])[A-Za-z0-9]{36}NRAL(?![A-Za-z0-9])")
_INI_OPTION = re.compile(r"^[ \t]*license_key[ \t]*[=:]", re.MULTILINE | re.IGNORECASE)


def holds_key_literal(data):
    return bool(_KEY_LITERAL.search(data))


def _tracked_files():
    listed = subprocess.run(
        ["git", "ls-files", "-z"], cwd=REPO_ROOT, check=True, capture_output=True
    ).stdout
    return [name for name in listed.decode().split("\0") if name]


class NewRelicLicenceKeyTests(SimpleTestCase):
    def test_no_tracked_file_holds_a_licence_key(self):
        names = _tracked_files()
        self.assertIn("newrelic.ini", names)
        offenders = [
            name
            for name in names
            if (REPO_ROOT / name).is_file()
            and holds_key_literal((REPO_ROOT / name).read_bytes())
        ]
        self.assertEqual(offenders, [], "a licence key literal is tracked in these files")

    def test_a_licence_key_literal_is_detected(self):
        self.assertTrue(holds_key_literal(f"license_key = {FAKE_KEY}\n".encode()))
        self.assertTrue(holds_key_literal(f'KEY="eu01xx{FAKE_KEY[6:]}"'.encode()))
        self.assertFalse(holds_key_literal(FAKE_KEY[1:].encode()))
        self.assertFalse(holds_key_literal(("a" + FAKE_KEY).encode()))

    def test_newrelic_ini_has_no_license_key_option(self):
        text = (REPO_ROOT / "newrelic.ini").read_text(encoding="utf-8")
        # Even an empty value would override the environment variable.
        self.assertFalse(bool(_INI_OPTION.search(text)), "newrelic.ini sets license_key")
        for line in ("license_key = x", "license_key=", "  license_key: x"):
            with self.subTest(line=line):
                self.assertTrue(_INI_OPTION.search(f"[newrelic]\n{line}\n"))

    def test_the_agent_takes_the_key_from_the_environment(self):
        # A separate process: initialize() installs import hooks. It reads the
        # configuration only and does not connect.
        code = (
            "import os, newrelic.agent as agent\n"
            "agent.initialize('newrelic.ini')\n"
            "print(agent.global_settings().license_key == os.environ['NEW_RELIC_LICENSE_KEY'])\n"
        )
        result = subprocess.run(
            [sys.executable, "-c", code],
            cwd=REPO_ROOT,
            env=dict(os.environ, NEW_RELIC_LICENSE_KEY=FAKE_KEY),
            check=True,
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.stdout.strip().splitlines()[-1], "True")

    def _initialize_calls(self, value):
        with patch.dict(os.environ), patch("newrelic.agent.initialize") as initialize:
            os.environ.pop("NEW_RELIC_LICENSE_KEY", None)
            if value is not None:
                os.environ["NEW_RELIC_LICENSE_KEY"] = value
            runpy.run_path(str(REPO_ROOT / "manage.py"), run_name="manage_under_test")
        return initialize.call_args_list

    def test_manage_starts_the_agent_only_with_a_key(self):
        for value in (None, "", "  \n"):
            with self.subTest(value=value):
                self.assertEqual(self._initialize_calls(value), [])
        calls = self._initialize_calls(FAKE_KEY)
        self.assertEqual([call.args for call in calls], [("newrelic.ini",)])

    def test_the_image_build_is_not_given_the_key(self):
        paths = [REPO_ROOT / name for name in ("Dockerfile", "Base.Dockerfile", ".env-prod")]
        paths += sorted((REPO_ROOT / ".github" / "workflows").glob("*.yml"))
        self.assertEqual(
            [p.name for p in paths if "NEW_RELIC_LICENSE_KEY" in p.read_text(encoding="utf-8")],
            [],
        )
