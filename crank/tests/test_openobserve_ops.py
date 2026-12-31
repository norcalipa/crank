# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""Checks for `ops/openobserve/` (OpenObserve plan, OO3).

The manifest is applied by hand, so its text is all CI can check: each rule runs
on the real file (no problems) and on a mutated copy (problems). `sync.py` runs
against a fake of the OpenObserve API on the loopback interface.
"""

import base64
import contextlib
import copy
import importlib.util
import io
import json
import os
import re
import runpy
import stat
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock
from urllib.parse import urlsplit

import yaml
from django.test import SimpleTestCase

from crank.services import monitoring

REPO_ROOT = Path(__file__).resolve().parents[2]
OPS = REPO_ROOT / "ops" / "openobserve"
WORKFLOWS = REPO_ROOT / ".github" / "workflows"
VOLUME_MOUNT = "/data/openobserve/mnt/"
OUTBOUND_OFF = {
    "ZO_TELEMETRY": "false",
    "ZO_MMDB_DISABLE_DOWNLOAD": "true",
    "ZO_MODEL_PRICING_ENABLED": "false",
    "ZO_REGEX_PATTERNS_SOURCE_URL": "",
    "ZO_USAGE_REPORTING_ENABLED": "false",
}

_spec = importlib.util.spec_from_file_location("openobserve_sync", OPS / "sync.py")
sync = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(sync)


def _manifest():
    text = (OPS / "openobserve.yml").read_text(encoding="utf-8")
    return list(yaml.safe_load_all(text))


def _kind(documents, kind):
    return next(d for d in documents if d["kind"] == kind)


def _containers(documents):
    pod = _kind(documents, "Deployment")["spec"]["template"]["spec"]
    return pod.get("initContainers", []) + pod["containers"]


def image_problems(documents):
    return [
        c["name"]
        for c in _containers(documents)
        if not re.search(r"@sha256:[0-9a-f]{64}$", c["image"])
    ]


def namespace_problems(documents):
    problems = []
    for document in documents:
        metadata = document["metadata"]
        if document["kind"] == "Namespace":
            name = metadata["name"]
        elif document["kind"] == "PersistentVolume":
            name = document["spec"]["claimRef"]["namespace"]
        else:
            name = metadata.get("namespace")
        if name != "observability":
            problems.append(f"{document['kind']}: namespace {name}")
    return problems


def exposure_problems(documents):
    problems = [d["kind"] for d in documents if d["kind"] in ("Secret", "Ingress")]
    for document in documents:
        spec = document.get("spec") or {}
        if document["kind"] == "Service" and (
            spec.get("type") == "LoadBalancer" or "externalIPs" in spec
        ):
            problems.append("Service is exposed")
    problems += [f"{c['name']}: envFrom" for c in _containers(documents) if "envFrom" in c]
    return problems


def limit_problems(documents):
    return [
        f"{c['name']}: no {resource} limit"
        for c in _containers(documents)
        for resource in ("cpu", "memory")
        if resource not in ((c.get("resources") or {}).get("limits") or {})
    ]


def volume_problems(documents):
    """The path exists only inside the image, so an unmounted image stops the pod."""
    path = _kind(documents, "PersistentVolume")["spec"]["local"]["path"]
    inside = path.startswith(VOLUME_MOUNT) and ".." not in path
    return [] if inside else [f"volume path {path} is not inside {VOLUME_MOUNT}"]


def outbound_problems(documents):
    env = {e["name"]: e.get("value") for e in _containers(documents)[0]["env"]}
    return [name for name, value in OUTBOUND_OFF.items() if env.get(name) != value]


def workflow_problems(texts):
    """Only build-image.yml may mention `ops/`, and only to ignore it."""
    problems = []
    for name, text in texts.items():
        lines = [line.strip() for line in text.splitlines()]
        if name == "build-image.yml":
            on = yaml.safe_load(text)[True]
            if "ops/**" not in on["push"]["paths-ignore"]:
                problems.append("build-image.yml does not ignore ops/**")
            lines = [line for line in lines if line != "- 'ops/**'"]
        problems += [
            f"{name}: {line}"
            for line in lines
            if re.search(r"(?<![\w-])ops/|openobserve\.yml|sync\.py|streams\.yml", line)
        ]
    return problems


RULES = (
    image_problems,
    namespace_problems,
    exposure_problems,
    limit_problems,
    volume_problems,
    outbound_problems,
)


class ManifestLintTests(SimpleTestCase):
    def test_the_real_manifest_passes_every_rule(self):
        documents = _manifest()
        self.assertEqual(len(_containers(documents)), 2)
        for rule in RULES:
            with self.subTest(rule=rule.__name__):
                self.assertEqual(rule(documents), [])

    def _assert_flagged(self, rule, mutate):
        documents = copy.deepcopy(_manifest())
        mutate(documents)
        self.assertNotEqual(rule(documents), [])

    def test_a_tag_without_a_digest_is_flagged(self):
        for index in (0, 1):
            self._assert_flagged(
                image_problems,
                lambda d: _containers(d)[index].update(image="openobserve:v1.3.0"),
            )

    def test_the_crank_namespace_is_flagged(self):
        for kind in ("Deployment", "Service", "PersistentVolumeClaim"):
            self._assert_flagged(
                namespace_problems,
                lambda d: _kind(d, kind)["metadata"].update(namespace="crank"),
            )
        self._assert_flagged(
            namespace_problems,
            lambda d: _kind(d, "Namespace")["metadata"].update(name="crank"),
        )

    def test_secrets_ingress_load_balancers_and_env_from_are_flagged(self):
        for kind in ("Secret", "Ingress"):
            self._assert_flagged(
                exposure_problems,
                lambda d: d.append({"kind": kind, "metadata": {"name": "x"}}),
            )
        self._assert_flagged(
            exposure_problems,
            lambda d: _kind(d, "Service")["spec"].update(type="LoadBalancer"),
        )
        self._assert_flagged(
            exposure_problems, lambda d: _containers(d)[1].update(envFrom=[])
        )

    def test_a_missing_limit_is_flagged(self):
        for index in (0, 1):
            self._assert_flagged(
                limit_problems,
                lambda d: _containers(d)[index]["resources"].pop("limits"),
            )

    def test_a_volume_on_the_bare_disk_is_flagged(self):
        self._assert_flagged(
            volume_problems,
            lambda d: _kind(d, "PersistentVolume")["spec"]["local"].update(
                path="/data/openobserve/data"
            ),
        )

    def test_an_outbound_feature_left_on_is_flagged(self):
        for name in OUTBOUND_OFF:
            self._assert_flagged(
                outbound_problems,
                lambda d: _containers(d)[0].update(
                    env=[e for e in _containers(d)[0]["env"] if e["name"] != name]
                ),
            )


class DeployWorkflowTests(SimpleTestCase):
    def _texts(self):
        return {
            p.name: p.read_text(encoding="utf-8") for p in WORKFLOWS.glob("*.yml")
        }

    def test_no_workflow_deploys_the_ops_folder(self):
        texts = self._texts()
        self.assertIn("deploy-home.yml", texts)
        self.assertEqual(workflow_problems(texts), [])

    def test_a_workflow_that_applies_the_manifest_is_flagged(self):
        texts = self._texts()
        texts["deploy-home.yml"] += "\n  k3s kubectl apply -f ops/openobserve/openobserve.yml"
        self.assertNotEqual(workflow_problems(texts), [])

    def test_building_an_image_for_an_ops_change_is_flagged(self):
        texts = self._texts()
        texts["build-image.yml"] = texts["build-image.yml"].replace("- 'ops/**'", "")
        self.assertNotEqual(workflow_problems(texts), [])


class SchemaTests(SimpleTestCase):
    def setUp(self):
        self.streams = {s["name"]: s for s in sync.load_streams()}

    def test_the_operation_stream_has_every_allowed_key(self):
        self.assertEqual(
            set(self.streams["crank_operation"]["fields"]),
            {key.lower() for key in monitoring._SAFE_KEYS},
        )

    def test_the_vitals_stream_matches_what_the_sidecar_sends(self):
        script = _containers(_manifest())[1]["args"][0]
        self.assertEqual(
            set(re.findall(r'\\"(\w+)\\":', script)),
            set(self.streams["host_vitals"]["fields"]),
        )

    def test_the_server_alerts(self):
        alerts = {a["name"]: a for a in sync.load_alerts()}
        self.assertEqual(
            {
                name: (
                    a["stream_name"],
                    a["query_condition"]["sql"].rsplit(" ", 2)[1:],
                    a["trigger_condition"]["period"],
                )
                for name, a in alerts.items()
            },
            {
                "root-disk-low": ("host_vitals", ["<", "8"], 15),
                "telemetry-volume-high": ("host_vitals", [">", "70"], 15),
                "crank-silent": ("crank_app", ["<", "1"], 15),
                "crank-errors": ("crank_app", [">", "5"], 15),
            },
        )
        for alert in alerts.values():
            sql = alert["query_condition"]["sql"]
            fields = self.streams[alert["stream_name"]]["fields"]
            columns = set(re.findall(r"\b[a-z]+(?:_[a-z]+)+\b|\brecord_type\b", sql))
            self.assertLessEqual(columns - {alert["stream_name"]}, set(fields))

    def test_the_comparison_goes_in_having(self):
        body = sync.alert_body(
            {
                "name": "a",
                "sql": "SELECT count(*) FILTER (WHERE x = 1)\n FROM s  WHERE y = 'z'",
                "window": "7 days",
                "threshold": 3,
                "operator": "above",
                "recovery": "r",
            }
        )
        self.assertEqual(
            body["query_condition"]["sql"],
            "SELECT count(*) FILTER (WHERE x = 1) AS value FROM s WHERE y = 'z' "
            "HAVING count(*) FILTER (WHERE x = 1) > 3",
        )
        self.assertEqual(body["trigger_condition"]["period"], 10080)

    def test_unsupported_alert_text_is_refused(self):
        with self.assertRaises(ValueError):
            sync.window_minutes("2 weeks")
        with self.assertRaises(ValueError):
            sync.alert_body({"name": "a", "sql": "DELETE FROM s"})


class FakeOpenObserve(ThreadingHTTPServer):
    """The parts of the API that sync.py uses, kept in memory."""

    daemon_threads = True

    def __init__(self):
        super().__init__(("127.0.0.1", 0), _Handler)
        self.streams = {}
        self.alerts = {}
        self.tokens = []
        self.destinations = set()
        self.writes = []
        self.fail = None
        self.token_enabled = True


class _Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _answer(self, status, body=None):
        data = json.dumps(body).encode()
        self.send_response(status)
        if status == 302:
            self.send_header("Location", "/elsewhere")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _handle(self):
        server = self.server
        expected = base64.b64encode(b"admin@example.com:right").decode()
        if self.headers["Authorization"] != f"Basic {expected}":
            return self._answer(401)
        if server.fail:
            return self._answer(server.fail, {"message": "o2oi_in_an_error"})
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length)) if length else None
        if self.command != "GET":
            server.writes.append((self.command, self.path))
        parts = urlsplit(self.path).path.strip("/").split("/")
        if "streams" in parts:
            action = parts[4] if len(parts) > 4 else None
            return self._streams(parts[3], action, body)
        if "destinations" in parts:
            found = parts[-1] in server.destinations
            return self._answer(200 if found else 404, {})
        if "ingestion-tokens" in parts:
            return self._tokens(body)
        if parts[:2] == ["api", "v2"]:
            return self._alerts(parts[4:], body)
        return self._answer(404)

    def _streams(self, name, action, body):
        streams = self.server.streams
        if self.command == "GET":
            if name not in streams:
                return self._answer(404)
            fields = [{"name": n, "type": t} for n, t in streams[name].items()]
            extra = [{"name": "_timestamp", "type": "Int64"}]
            return self._answer(200, {"schema": fields + extra})
        if action == "update_fields":
            streams[name].update({f["name"]: f["data_type"] for f in body["fields"]})
        else:
            streams[name] = {f["name"]: f["type"] for f in body["fields"]}
        return self._answer(200, {})

    do_GET = do_POST = do_PUT = _handle

    def _alerts(self, rest, body):
        alerts = self.server.alerts
        if self.command == "GET" and not rest:
            items = [{"name": a["name"], "alert_id": i} for i, a in alerts.items()]
            return self._answer(200, {"list": items})
        identifier = rest[0] if rest else f"id{len(alerts)}"
        if self.command == "GET":
            return self._answer(200, alerts[identifier])
        # The real server adds settings of its own.
        stored = copy.deepcopy(body)
        stored["trigger_condition"]["align_time"] = True
        stored["owner"] = "admin@example.com"
        alerts[identifier] = stored
        return self._answer(200, {})

    def _tokens(self, body):
        tokens = self.server.tokens
        if self.command == "POST":
            tokens.append(
                {
                    "name": body["name"],
                    "token": "o2oi_" + "f" * 24,
                    "enabled": self.server.token_enabled,
                }
            )
        return self._answer(200, {"data": tokens})


class SyncTests(SimpleTestCase):
    def setUp(self):
        self.server = FakeOpenObserve()
        threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.env = mock.patch.dict(
            os.environ,
            {
                "ZO_ROOT_USER_EMAIL": "admin@example.com",
                "ZO_ROOT_USER_PASSWORD": "right",
                "http_proxy": "http://127.0.0.1:9",
            },
        )
        self.env.start()
        self.addCleanup(self.env.stop)

    def run_sync(self, *arguments):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            status = sync.main(["--url", self.url + "/", *arguments])
        return status, out.getvalue() + err.getvalue()

    def names(self):
        return [a["name"] for a in sync.load_alerts()]

    def test_apply_without_a_destination_creates_streams_and_skips_alerts(self):
        status, output = self.run_sync("apply")
        self.assertEqual(status, 0, output)
        self.assertEqual(
            set(self.server.streams), {s["name"] for s in sync.load_streams()}
        )
        self.assertEqual(self.server.alerts, {})
        for name in self.names():
            self.assertIn(
                f"skipped alert {name}: no alert destination named 'owner'", output
            )

    def test_check_reports_skipped_alerts_as_pending_not_as_drift(self):
        self.run_sync("apply")
        self.server.writes.clear()
        status, output = self.run_sync("check")
        self.assertEqual(status, 0, output)
        self.assertNotIn("DIFFERENT", output)
        for name in self.names():
            self.assertIn(f"PENDING SETUP alert {name}", output)
        self.assertIn("0 difference(s), 4 alert(s) pending setup", output)
        self.assertEqual(self.server.writes, [])

    def test_drift_fails_the_check_while_alerts_are_pending(self):
        self.run_sync("apply")
        del self.server.streams["host_vitals"]["load1"]
        status, output = self.run_sync("check")
        self.assertEqual(status, 1, output)
        self.assertIn("DIFFERENT stream host_vitals: field load1 is missing", output)
        self.assertIn("1 difference(s), 4 alert(s) pending setup", output)

    def test_a_later_apply_creates_the_alerts_and_then_changes_nothing(self):
        self.run_sync("apply")
        self.server.destinations.add("owner")
        status, output = self.run_sync("check")
        self.assertEqual(status, 1, output)
        self.assertIn("DIFFERENT alert crank-silent: does not exist", output)
        status, output = self.run_sync("apply")
        self.assertEqual(status, 0, output)
        self.assertEqual(
            sorted(a["name"] for a in self.server.alerts.values()), sorted(self.names())
        )
        self.server.writes.clear()
        self.assertEqual(self.run_sync("apply"), (0, "apply finished\n"))
        self.assertEqual(
            self.run_sync("check"),
            (0, "0 difference(s), 0 alert(s) pending setup\n"),
        )
        self.assertEqual(self.server.writes, [])

    def test_check_names_each_difference_and_apply_repairs_it(self):
        self.server.destinations.add("owner")
        self.run_sync("apply")
        alert = self.server.alerts["id0"]
        alert["enabled"] = False
        alert["trigger_condition"]["period"] = 1
        del self.server.streams["crank"]
        status, output = self.run_sync("check")
        self.assertEqual(status, 1, output)
        self.assertIn("DIFFERENT stream crank: does not exist", output)
        self.assertIn(f"alert {alert['name']}: enabled differs", output)
        self.assertIn(
            f"alert {alert['name']}: trigger_condition.period differs", output
        )
        status, output = self.run_sync("apply")
        self.assertEqual(status, 0, output)
        self.assertIn(f"updated alert {alert['name']}", output)
        self.assertEqual(self.run_sync("check")[0], 0)

    def test_an_existing_alert_is_not_rewritten_without_a_destination(self):
        self.server.destinations.add("owner")
        self.run_sync("apply")
        self.server.destinations.clear()
        self.server.alerts["id0"]["enabled"] = False
        self.server.writes.clear()
        status, output = self.run_sync("apply")
        self.assertEqual(status, 0, output)
        self.assertIn("1 alert(s) skipped", output)
        self.assertEqual(self.server.writes, [])
        self.assertEqual(self.run_sync("check")[0], 1)

    def test_apply_adds_a_missing_field_and_reports_a_type_it_cannot_change(self):
        self.run_sync("apply")
        del self.server.streams["host_vitals"]["load1"]
        self.server.streams["host_vitals"]["root_free"] = "Utf8"
        status, output = self.run_sync("apply")
        self.assertEqual(status, 1, output)
        self.assertIn("added to stream host_vitals: load1", output)
        self.assertIn("field root_free is Utf8, not Int64", output)
        self.assertIn("apply finished with problems", output)
        status, output = self.run_sync("check")
        self.assertEqual(status, 1)
        self.assertIn("DIFFERENT stream host_vitals: field root_free is Utf8", output)

    def test_a_wrong_password_is_refused_without_printing_it(self):
        with mock.patch.dict(os.environ, {"ZO_ROOT_USER_PASSWORD": "hunter2"}):
            status, output = self.run_sync("check")
        self.assertEqual(status, 2)
        self.assertIn("HTTP 401 (wrong email or password?)", output)
        self.assertNotIn("hunter2", output)

    def test_a_server_error_or_redirect_does_not_print_the_answer(self):
        for code in (500, 302):
            self.server.fail = code
            status, output = self.run_sync("apply")
            self.assertEqual(status, 2)
            self.assertIn(f"HTTP {code}", output)
            self.assertNotIn("o2oi_", output)

    def test_a_server_that_is_not_there(self):
        self.url = "http://127.0.0.1:1"
        status, output = self.run_sync("check")
        self.assertEqual(status, 2)
        self.assertIn("error: GET /api/default/streams/crank", output)

    def test_the_credentials_are_prompted_for_when_not_set(self):
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch(
            "builtins.input", return_value="admin@example.com"
        ), mock.patch("getpass.getpass", return_value="right") as prompt:
            status, output = self.run_sync("apply")
        self.assertEqual(status, 0, output)
        prompt.assert_called_once()

    def test_there_is_no_password_argument(self):
        for argument in ("--password=x", "--pass=x"):
            with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                sync.main(["--url", self.url, argument, "check"])

    def test_it_runs_as_a_script(self):
        out = io.StringIO()
        with mock.patch("sys.argv", ["sync.py", "--help"]), self.assertRaises(
            SystemExit
        ) as stopped, contextlib.redirect_stdout(out):
            runpy.run_path(str(OPS / "sync.py"), run_name="__main__")
        self.assertEqual(stopped.exception.code, 0)
        self.assertIn("check", out.getvalue())

    def test_token_writes_a_private_file_and_prints_no_secret(self):
        previous = os.umask(0o277)
        self.addCleanup(os.umask, previous)
        with tempfile.TemporaryDirectory() as folder:
            os.chmod(folder, 0o700)
            out = Path(folder) / "oo.env"
            status, output = self.run_sync("token", "crank", "--out", str(out))
            self.assertEqual(status, 0, output)
            self.assertEqual(stat.S_IMODE(out.stat().st_mode), 0o600)
            token = self.server.tokens[0]["token"]
            self.assertEqual(out.read_text(), f"OPENOBSERVE_INGEST_TOKEN={token}\n")
            self.assertNotIn("o2oi_", output)

    def test_token_reuses_an_existing_token_and_never_overwrites_a_file(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder) / "oo.env"
            out.write_text("keep")
            status, output = self.run_sync("token", "crank", "--out", str(out))
            self.assertEqual(status, 2)
            self.assertIn("already exists", output)
            self.assertEqual(out.read_text(), "keep")
            self.assertEqual(self.server.tokens, [])
            for name in ("a", "b"):
                status, _ = self.run_sync("token", "crank", "--out", f"{folder}/{name}")
                self.assertEqual(status, 0)
            self.assertEqual(len(self.server.tokens), 1)

    def test_a_disabled_token_is_not_written(self):
        self.server.token_enabled = False
        with tempfile.TemporaryDirectory() as folder:
            status, output = self.run_sync("token", "crank", "--out", f"{folder}/x")
            self.assertEqual(status, 2)
            self.assertIn("disabled", output)
            self.assertFalse(os.path.exists(f"{folder}/x"))
