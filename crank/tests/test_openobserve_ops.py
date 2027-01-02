# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""Checks for `ops/openobserve/` (OpenObserve plan, OO3).

The manifest is applied by hand, so its text is all CI can check: each rule runs
on the real file (no problems) and on a mutated copy (problems). `sync.py` and
the sidecar's script run against a fake of the OpenObserve API on the loopback
interface.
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
import signal
import stat
import subprocess
import tempfile
import textwrap
import threading
import time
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
    """The data directory is the capped volume, and only exists when it is mounted."""
    problems = []
    volume = _kind(documents, "PersistentVolume")
    path = volume["spec"]["local"]["path"]
    if not path.startswith(VOLUME_MOUNT) or ".." in path:
        problems.append(f"volume path {path} is not inside {VOLUME_MOUNT}")
    claim = _kind(documents, "PersistentVolumeClaim")
    if claim["spec"].get("volumeName") != volume["metadata"]["name"]:
        problems.append("the claim does not name the volume")
    pod = _kind(documents, "Deployment")["spec"]["template"]["spec"]
    data = next(v for v in pod["volumes"] if v["name"] == "data")
    if data.get("persistentVolumeClaim", {}).get("claimName") != claim["metadata"]["name"]:
        problems.append("the data volume is not the claim")
    server = pod["containers"][0]
    mounts = {m["name"]: m["mountPath"] for m in server["volumeMounts"]}
    env = {e["name"]: e.get("value") for e in server["env"]}
    if (env.get("ZO_DATA_DIR") or "").rstrip("/") != mounts.get("data"):
        problems.append("ZO_DATA_DIR is not where the data volume is mounted")
    return problems


def sidecar_image_problems(documents):
    """The server image has no shell, so the sidecar cannot run in it."""
    server, sidecar = _kind(documents, "Deployment")["spec"]["template"]["spec"]["containers"]
    repository = lambda container: re.split(r"[:@]", container["image"])[0]
    return [sidecar["name"]] if repository(sidecar) == repository(server) else []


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
    sidecar_image_problems,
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

    def test_a_pod_that_does_not_use_the_capped_volume_is_flagged(self):
        def pod(d):
            return _kind(d, "Deployment")["spec"]["template"]["spec"]

        def data_volume(d):
            return next(v for v in pod(d)["volumes"] if v["name"] == "data")

        def empty_dir(d):
            data_volume(d).pop("persistentVolumeClaim")
            data_volume(d)["emptyDir"] = {}

        def data_dir(d):
            next(e for e in _containers(d)[0]["env"] if e["name"] == "ZO_DATA_DIR")[
                "value"
            ] = "/tmp/"

        for mutate in (
            empty_dir,
            data_dir,
            lambda d: data_volume(d)["persistentVolumeClaim"].update(claimName="x"),
            lambda d: _containers(d)[0]["volumeMounts"][0].update(mountPath="/x"),
            lambda d: _kind(d, "PersistentVolumeClaim")["spec"].update(volumeName="x"),
        ):
            self._assert_flagged(volume_problems, mutate)

    def test_a_sidecar_in_the_server_image_is_flagged(self):
        self._assert_flagged(
            sidecar_image_problems,
            lambda d: _containers(d)[1].update(image=_containers(d)[0]["image"]),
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
        # The application alerts are covered in test_openobserve_queries.py.
        alerts = {
            a["name"]: a for a in sync.load_alerts() if a["stream_name"] != "crank_operation"
        }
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
                "vitals-silent": ("host_vitals", ["<", "1"], 15),
                "crank-silent": ("crank_app", ["<", "1"], 15),
                "crank-errors": ("crank_app", [">", "5"], 15),
            },
        )
        for alert in alerts.values():
            sql = alert["query_condition"]["sql"]
            fields = self.streams[alert["stream_name"]]["fields"]
            columns = set(re.findall(r"\b[a-z]+(?:_[a-z]+)+\b|\brecord_type\b", sql))
            self.assertLessEqual(columns - {alert["stream_name"]}, set(fields))

    def test_every_alert_is_evaluated_and_sent_to_the_owner(self):
        for alert in sync.load_alerts():
            with self.subTest(alert=alert["name"]):
                period = alert["trigger_condition"]["period"]
                self.assertEqual(
                    alert["trigger_condition"],
                    {
                        "period": period,
                        "operator": ">=",
                        "threshold": 1,
                        "frequency": 5,
                        "frequency_type": "minutes",
                        "silence": 60,
                    },
                )
                self.assertEqual(alert["destinations"], ["owner"])
                self.assertIs(alert["is_real_time"], False)
                self.assertIs(alert["enabled"], alert["name"] != "no-recent-success")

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
        self.paths = []
        self.rows = []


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
        server.paths.append(urlsplit(self.path).path)
        if self.path == "/api/default/host_vitals/_json":
            return self._ingest()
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

    def _ingest(self):
        rows = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        expected = base64.b64encode(b"vitals:good").decode()
        if self.headers["Authorization"] != f"Basic {expected}":
            return self._answer(401)
        self.server.rows += rows
        return self._answer(200, {})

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
            items = [
                {"name": a["name"], "alert_id": i, "enabled": a["enabled"]}
                for i, a in alerts.items()
            ]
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


def _fake_server(test):
    server = FakeOpenObserve()
    threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
    test.addCleanup(server.server_close)
    test.addCleanup(server.shutdown)
    return server


def _kill_group(pid):
    # The shell can exit before it starts `sleep`, which leaves the group empty.
    with contextlib.suppress(ProcessLookupError):
        os.killpg(pid, signal.SIGKILL)


class SidecarScriptTests(SimpleTestCase):
    """The manifest's script, run by the local `sh` with its two paths replaced."""

    def setUp(self):
        self.server = _fake_server(self)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.log = Path(folder.name) / "log"
        sidecar = _containers(_manifest())[1]
        script = sidecar["args"][0]
        script = script.replace("127.0.0.1:5080", f"127.0.0.1:{self.server.server_port}")
        self.command = sidecar["command"][1:] + [script.replace("used /data", f"used {folder.name}")]
        # `df -P PATH`, with other figures for the root disk than for the volume.
        df = Path(folder.name) / "df"
        df.write_text(
            '#!/bin/sh\nif [ "$2" = / ]; then u=1 f=2; else u=3 f=4; fi\n'
            'printf "header\\ndisk 9 %s %s 9%% /\\n" "$u" "$f"\n'
        )
        df.chmod(0o700)
        self.path = f"{folder.name}{os.pathsep}{os.environ['PATH']}"

    def start(self, token):
        with self.log.open("w") as log:
            process = subprocess.Popen(
                ["sh", *self.command],
                env={"PATH": self.path, "TOKEN": token},
                stdout=log,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        # The group holds the `sleep` that outlives the shell outside a container.
        self.addCleanup(process.wait)
        self.addCleanup(_kill_group, process.pid)
        return process

    def wait_for(self, condition):
        deadline = time.monotonic() + 15
        while not condition():
            self.assertLess(time.monotonic(), deadline, self.log.read_text())
            time.sleep(0.05)

    def test_it_posts_a_row_and_stops_on_sigterm(self):
        process = self.start("good")
        self.wait_for(lambda: self.server.rows)
        self.assertEqual(
            set(self.server.rows[0]),
            {f for s in sync.load_streams() if s["name"] == "host_vitals" for f in s["fields"]},
        )
        disks = ("root_used", "root_free", "telemetry_used", "telemetry_free")
        self.assertEqual(
            [self.server.rows[0][name] for name in disks], [1024, 2048, 3072, 4096]
        )
        process.send_signal(signal.SIGTERM)
        self.assertEqual(process.wait(timeout=10), 0)

    def test_a_refused_post_is_logged(self):
        self.start("disabled")
        self.wait_for(lambda: "401" in self.log.read_text())
        self.assertEqual(self.server.rows, [])


class VolumeRunbookTests(SimpleTestCase):
    def test_creating_the_volume_stops_when_the_image_exists(self):
        runbook = (REPO_ROOT / "docs" / "runbook-openobserve.md").read_text(encoding="utf-8")
        scripts = re.findall(r"sudo sh -euc '\n(.*?)\n *'\n", runbook, re.S)
        # Only creation may format: the other blocks run on a volume with history.
        formatting = [block for block in scripts if "mkfs" in block]
        self.assertEqual(len(formatting), 1)
        script = formatting[0]
        with tempfile.TemporaryDirectory() as folder:
            image = Path(folder) / "volume.img"
            image.write_text("history")
            done = subprocess.run(
                # Nothing is on PATH, so no command after the guard can run.
                ["/bin/sh", "-euc", script.replace("/data/openobserve", folder)],
                env={"PATH": "/nonexistent"},
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(done.returncode, 1, done.stderr)
            self.assertIn("already exists. Nothing was changed.", done.stderr)
            self.assertEqual(image.read_text(), "history")


def _runbook_blocks():
    text = (REPO_ROOT / "docs" / "runbook-openobserve.md").read_text(encoding="utf-8")
    return [
        textwrap.dedent(block)
        for block in re.findall(r"^ *```sh\n(.*?)^ *```$", text, re.M | re.S)
    ]


def _block(*marks):
    # A mark that starts with a newline matches only an unindented line.
    found = [b for b in _runbook_blocks() if all(mark in f"\n{b}" for mark in marks)]
    assert len(found) == 1, (marks, len(found))
    return found[0]


#: The six chained blocks that delete or apply something after a step that can fail.
RUNBOOK_CHAINS = {
    "first tokens": ('oo token crank --out "$HOME/oo-crank.env" &&', "oo token vitals"),
    "sidecar token": ("oo token vitals-2",),
    "crank token": ("oo token crank-2",),
    "upgrade": ("git switch main", "scale deployment/openobserve"),
    "go back": ("D=DATE C=COMMIT",),
    "switch on": ("\nk3s kubectl -n crank create secret generic crank-telemetry",),
}
#: The two openobserve-root blocks. They shred the typed file whatever happened,
#: so they act on the saved exit status instead of stopping at the failed step.
ADMIN_SECRET_BLOCKS = {
    "first install": ("create namespace observability",),
    "replace": ("{\numask 077",),
}
_DESTRUCTIVE = re.compile(r"\b(delete|apply|create|restart|scale|mv|cp|shred)\b")

#: ``oo`` is a shell function in the runbook; everything else is a program.
_STUB = """#!/bin/sh
line="$(basename "$0") $*"
echo "$line" >> "$CALLS"
if [ "$(wc -l < "$CALLS")" -eq "$FAIL_AT" ]; then exit 1; fi
case "$line" in "editor "*) echo typed > "$1" ;; esac
case "$line" in *" get pods "*-o\\ name*) printf '%s' "$PODS" ;; esac
"""


class RunbookBlockTests(SimpleTestCase):
    def run_block(self, block, fail_at=0, pods="", prelude="oo() { stub-oo \"$@\"; }\n"):
        with tempfile.TemporaryDirectory() as folder:
            calls = Path(folder) / "calls"
            calls.touch()
            # ``sudo`` is only recorded, so nothing it would run is run.
            for name in ("k3s", "sudo", "git", "shred", "stub-oo", "editor"):
                stub = Path(folder) / name
                stub.write_text(_STUB)
                stub.chmod(0o700)
            subprocess.run(
                ["/bin/sh", "-c", prelude + block],
                env={
                    "PATH": f"{folder}{os.pathsep}/usr/bin{os.pathsep}/bin",
                    "HOME": folder,
                    "CALLS": str(calls),
                    "FAIL_AT": str(fail_at),
                    "PODS": pods,
                    "EDITOR": "editor",
                    "TMPDIR": folder,
                },
                capture_output=True,
                timeout=30,
            )
            return calls.read_text().splitlines()

    def test_nothing_is_deleted_or_applied_after_a_failed_step(self):
        for label, marks in RUNBOOK_CHAINS.items():
            block = _block(*marks)
            complete = self.run_block(block)
            self.assertTrue(any(_DESTRUCTIVE.search(call) for call in complete), label)
            for step, call in enumerate(complete, start=1):
                # ``wait`` may fail when the pod is already gone; the next
                # line checks for that itself. ``go back`` ends in a pipeline:
                # its two sides start together, and nothing follows them.
                if " wait " in call or "git show" in call or call.endswith("apply -f -"):
                    continue
                with self.subTest(block=label, failed=call):
                    after = self.run_block(block, fail_at=step)[step:]
                    self.assertEqual(
                        [c for c in after if _DESTRUCTIVE.search(c)], []
                    )

    def test_a_failed_admin_secret_step_applies_and_restarts_nothing(self):
        acting = re.compile(r" (apply -f|rollout restart) ")
        for label, marks in ADMIN_SECRET_BLOCKS.items():
            block = _block(*marks)
            complete = self.run_block(block)
            self.assertTrue(any(acting.search(call) for call in complete), label)
            steps = [
                (step, call)
                for step, call in enumerate(complete, start=1)
                if call.startswith("editor ") or " secret " in call
            ]
            self.assertEqual(len(steps), 3, steps)
            for step, call in steps:
                with self.subTest(block=label, failed=call):
                    after = self.run_block(block, fail_at=step)[step:]
                    self.assertEqual(
                        [c for c in after if acting.search(c) or " secret " in c], []
                    )
                    self.assertTrue(any(c.startswith("shred -u ") for c in after), after)

    def test_a_pod_still_running_stops_the_upgrade_and_the_way_back(self):
        for label in ("upgrade", "go back"):
            with self.subTest(block=label):
                calls = self.run_block(_block(*RUNBOOK_CHAINS[label]), pods="pod/openobserve-1")
                self.assertTrue(any("--replicas=0" in c for c in calls))
                self.assertEqual([c for c in calls if re.search(r" (cp|mv|apply) ", c)], [])

    def test_finished_pods_are_not_waited_for(self):
        live = "--field-selector=status.phase!=Failed,status.phase!=Succeeded"
        for label in ("upgrade", "go back"):
            with self.subTest(block=label):
                calls = self.run_block(_block(*RUNBOOK_CHAINS[label]))
                looking = [c for c in calls if " wait " in c or " get pods " in c]
                self.assertTrue(looking)
                for call in looking:
                    self.assertIn(live, call)

    def test_an_unset_commit_applies_nothing_from_a_new_terminal(self):
        last = _block(*RUNBOOK_CHAINS["go back"]).strip().splitlines()[-1]
        self.assertIn("apply -f -", last)
        self.assertEqual(
            [c for c in self.run_block(last) if c.startswith("git ")], []
        )
        self.assertIn("git show abc:ops/openobserve/openobserve.yml", self.run_block("C=abc\n" + last))

    def test_blocks_that_can_swallow_pasted_lines_are_braced(self):
        for marks in (
            ("findmnt /data/openobserve/mnt", "stat -c"),
            ("create namespace observability",),
            ('"${EDITOR:-nano}"', "rollout restart"),
        ):
            with self.subTest(block=marks[0]):
                lines = _block(*marks).strip().splitlines()
                self.assertEqual((lines[0], lines[-1]), ("{", "}"))

    def test_every_block_is_valid_shell(self):
        for block in _runbook_blocks():
            with self.subTest(block=block[:60]):
                done = subprocess.run(
                    ["/bin/sh", "-n", "-c", block], capture_output=True, text=True, timeout=10
                )
                self.assertEqual(done.returncode, 0, done.stderr)

    def test_the_runbook_says_how_to_find_a_copy_and_check_the_switch_on(self):
        text = (REPO_ROOT / "docs" / "runbook-openobserve.md").read_text(encoding="utf-8")
        self.assertIn("sudo ls /data/openobserve\n", text)
        switch_on = text.split("### 4. Switch crank on")[1].split("### HTTPS")[0]
        self.assertIn(
            "Then run the two checks under [Rotate a token](#rotate-a-token).", switch_on
        )


class SyncTests(SimpleTestCase):
    def setUp(self):
        self.server = _fake_server(self)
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
        self.assertEqual(len(self.names()), 17)
        self.assertEqual([path for _, path in self.server.writes if "alerts" in path], [])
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
        self.assertIn("0 difference(s), 17 alert(s) pending setup", output)
        self.assertEqual(self.server.writes, [])

    def test_drift_fails_the_check_while_alerts_are_pending(self):
        self.run_sync("apply")
        del self.server.streams["host_vitals"]["load1"]
        status, output = self.run_sync("check")
        self.assertEqual(status, 1, output)
        self.assertIn("DIFFERENT stream host_vitals: field load1 is missing", output)
        self.assertIn("1 difference(s), 17 alert(s) pending setup", output)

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

    def test_apply_keeps_the_success_alert_switched_off(self):
        self.server.destinations.add("owner")
        self.run_sync("apply")
        identifier, alert = next(
            (i, a) for i, a in self.server.alerts.items() if a["name"] == "no-recent-success"
        )
        self.assertIs(alert["enabled"], False)
        self.assertEqual(self.run_sync("check")[0], 0)
        # Switched on in the web page: reported, and switched off again.
        self.server.alerts[identifier]["enabled"] = True
        status, output = self.run_sync("check")
        self.assertEqual(status, 1, output)
        self.assertIn("DIFFERENT alert no-recent-success: enabled differs", output)
        self.run_sync("apply")
        self.assertIs(self.server.alerts[identifier]["enabled"], False)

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

    def test_an_alert_that_is_not_in_the_file_is_reported_and_kept(self):
        self.server.destinations.add("owner")
        self.run_sync("apply")
        old = copy.deepcopy(self.server.alerts["id0"])
        old["name"] = "renamed-away"
        self.server.alerts["old"] = old
        self.server.writes.clear()
        for command, expected in (("apply", 0), ("check", 1)):
            status, output = self.run_sync(command)
            self.assertEqual(status, expected, output)
        self.assertIn(
            "DIFFERENT alert renamed-away: enabled but not in monitoring.yaml", output
        )
        self.assertEqual(self.server.writes, [])
        old["enabled"] = False
        status, output = self.run_sync("check")
        self.assertEqual(status, 0, output)
        self.assertIn("IGNORED alert renamed-away", output)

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
            self.server.paths.clear()
            status, output = self.run_sync("apply")
            self.assertEqual(status, 2)
            self.assertIn(f"HTTP {code}", output)
            self.assertNotIn("o2oi_", output)
            # A followed redirect would take the admin password with it.
            self.assertEqual(len(self.server.paths), 1)
            self.assertNotIn("/elsewhere", self.server.paths)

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
            for name, reused in (("a", False), ("b", True)):
                status, output = self.run_sync("token", "crank", "--out", f"{folder}/{name}")
                self.assertEqual(status, 0)
                self.assertEqual("its value has not changed" in output, reused, output)
            self.assertEqual(len(self.server.tokens), 1)

    def test_a_disabled_token_is_not_written(self):
        self.server.token_enabled = False
        with tempfile.TemporaryDirectory() as folder:
            status, output = self.run_sync("token", "crank", "--out", f"{folder}/x")
            self.assertEqual(status, 2)
            self.assertIn("disabled", output)
            self.assertIn("choose a name not used before", output)
            self.assertFalse(os.path.exists(f"{folder}/x"))
