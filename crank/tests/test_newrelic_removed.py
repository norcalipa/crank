# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""The app neither needs nor is configured for the New Relic agent.

The package is still installed (``requirements.txt`` changes separately), so the
commands every pod and job run are started here with its import blocked.
"""

import ast
import http.client
import os
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from django.test import SimpleTestCase

REPO_ROOT = Path(__file__).resolve().parents[2]

_SETTINGS = """\
from crank.settings import *

DATABASES = {{"default": {{"ENGINE": "django.db.backends.sqlite3", "NAME": {db!r}}}}}
STATIC_ROOT = {static!r}
# Compressing every file takes minutes and has no bearing on what is imported.
STORAGES = {{
    **STORAGES,
    "staticfiles": {{"BACKEND": "django.contrib.staticfiles.storage.StaticFilesStorage"}},
}}
"""


def _kill_group(pid):
    try:
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def _tracked(pattern):
    listed = subprocess.run(
        ["git", "ls-files", "-z", pattern], cwd=REPO_ROOT, check=True, capture_output=True
    ).stdout
    return [REPO_ROOT / name for name in listed.decode().split("\0") if name]


def _imported_modules(path):
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if isinstance(node, ast.Import):
            yield from (alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            yield node.module


class NoNewRelicReferenceTests(SimpleTestCase):
    def test_no_python_file_imports_the_agent(self):
        offenders = [
            path.name
            for path in _tracked("*.py")
            if any(name.split(".")[0] == "newrelic" for name in _imported_modules(path))
        ]
        self.assertEqual(offenders, [])

    def test_no_workflow_or_build_file_is_given_a_new_relic_secret(self):
        paths = [REPO_ROOT / name for name in ("Dockerfile", "Base.Dockerfile", ".env-prod")]
        paths += _tracked(".github/workflows/*")
        self.assertEqual(
            [p.name for p in paths if "NEW_RELIC" in p.read_text(encoding="utf-8")], []
        )
        self.assertFalse((REPO_ROOT / "newrelic.ini").exists())

    def test_settings_do_not_instrument_at_import(self):
        modules = list(_imported_modules(REPO_ROOT / "crank" / "settings" / "base.py"))
        self.assertEqual([m for m in modules if m.startswith("opentelemetry")], [])


class CommandsWithoutNewRelicTests(SimpleTestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.scratch = Path(scratch.name)
        (self.scratch / "newrelic").mkdir()
        (self.scratch / "newrelic" / "__init__.py").write_text(
            "raise ImportError('newrelic is blocked')\n", encoding="utf-8"
        )
        (self.scratch / "blocked_settings.py").write_text(
            _SETTINGS.format(
                db=str(self.scratch / "db.sqlite3"), static=str(self.scratch / "static")
            ),
            encoding="utf-8",
        )
        self.env = dict(
            os.environ,
            PYTHONPATH=os.pathsep.join(
                filter(None, [str(self.scratch), os.environ.get("PYTHONPATH")])
            ),
            # As the image and every job run it.
            ENV="prod",
            DJANGO_SETTINGS_MODULE="blocked_settings",
            SECRET_KEY="test-only-not-a-secret",
            AGENT_RUN_ENABLED="true",
            AGENT_NOOP_ENABLED="true",
        )

    def run_python(self, *args):
        return subprocess.run(
            [sys.executable, *args],
            cwd=REPO_ROOT,
            env=self.env,
            capture_output=True,
            text=True,
            timeout=300,
        )

    def manage(self, *args):
        result = self.run_python("manage.py", *args)
        self.assertEqual(result.returncode, 0, result.stderr[-2000:])
        return result.stdout + result.stderr

    def test_the_block_is_in_effect(self):
        result = self.run_python("-c", "import newrelic.agent")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("newrelic is blocked", result.stderr)

    def test_migrate_agent_noop_and_collectstatic(self):
        self.manage("migrate", "--noinput")
        self.assertIn("noop: succeeded", self.manage("agent_noop"))
        self.manage("collectstatic", "--noinput")
        self.assertTrue((self.scratch / "static" / "admin").is_dir())

    def test_runserver_serves_a_request(self):
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        log = self.scratch / "runserver.log"
        with log.open("w") as output:
            # With the reloader, as the image runs it.
            server = subprocess.Popen(
                [sys.executable, "manage.py", "runserver", f"127.0.0.1:{port}"],
                cwd=REPO_ROOT,
                env=self.env,
                stdout=output,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        self.addCleanup(server.wait, 30)
        self.addCleanup(_kill_group, server.pid)
        status = self._status(server, port)
        self.assertEqual(status, 404, log.read_text(encoding="utf-8")[-2000:])

    def _status(self, server, port):
        deadline = time.monotonic() + 120
        status = None
        while status is None and time.monotonic() < deadline and server.poll() is None:
            connection = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
            try:
                connection.request("GET", "/no-such-page/")
                status = connection.getresponse().status
            except OSError:
                time.sleep(0.2)
            finally:
                connection.close()
        return status
